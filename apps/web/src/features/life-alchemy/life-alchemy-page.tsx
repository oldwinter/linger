import { useEffect, useId, useMemo, useState } from "react";
import { useParams } from "react-router";

import { LibrarySubpageShell } from "@/features/library/library-subpage-shell";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useTranslation } from "@/i18n/use-translation";
import "@/features/wiki/wiki-home-page.css";

import { lifeAlchemyMessages as m } from "./life-alchemy.messages";
import {
  useFlashbackAction,
  useGenerateLifeTicket,
  useLifeAlchemyOverview,
  useUndercurrentAction,
  useUpdateLifeTicket,
  type LifeTicketStampKind,
  type LifeUndercurrentActionKind,
} from "./queries";
import { SlowFlashbackBanner } from "./slow-flashback-banner";
import { TicketStubCard } from "./ticket-stub-card";
import { UndercurrentCard } from "./undercurrent-card";

function currentMonthKey(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const mo = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${mo}`;
}

function minSelectableMonthKey(): string {
  const now = new Date();
  const past = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 35, 1),
  );
  const y = past.getUTCFullYear();
  const mo = String(past.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${mo}`;
}

/**
 * Lazy-loaded Life Waste Alchemy page ("#05" light edition):
 * - Monthly perforated receipt ticket-stub wall (default strong redaction)
 * - Single quiet cross-time slow flashback card
 * - Silent 14-day undercurrent observation (zero streaks, zero red dots)
 */
export function LifeAlchemyPage() {
  const { t } = useTranslation();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const monthInputId = useId();

  const maxMonth = useMemo(() => currentMonthKey(), []);
  const minMonth = useMemo(() => minSelectableMonthKey(), []);
  const [selectedMonth, setSelectedMonth] = useState(maxMonth);

  // Strong editorial redaction stays strictly ON by default. Turning it off
  // requires an explicit inline two-step confirmation (never window.confirm).
  const [redact, setRedact] = useState(true);
  const [confirmingUnredact, setConfirmingUnredact] = useState(false);

  useEffect(() => {
    if (!confirmingUnredact) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setConfirmingUnredact(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [confirmingUnredact]);
  const [notice, setNotice] = useState<{
    text: string;
    isError: boolean;
  } | null>(null);

  const overview = useLifeAlchemyOverview(tenantId, redact, 6);
  const generateTicket = useGenerateLifeTicket(tenantId);
  const updateTicket = useUpdateLifeTicket(tenantId);
  const flashbackAction = useFlashbackAction(tenantId);
  const undercurrentAction = useUndercurrentAction(tenantId);

  function showNotice(text: string, isError = false) {
    setNotice({ isError, text });
  }

  function handleRedactionToggleClick() {
    if (redact) {
      setConfirmingUnredact(true);
    } else {
      setRedact(true);
      setConfirmingUnredact(false);
    }
  }

  function handleConfirmUnredact() {
    setRedact(false);
    setConfirmingUnredact(false);
  }

  async function handleGenerateMonth() {
    setNotice(null);
    try {
      await generateTicket.mutateAsync({
        monthKey: selectedMonth || maxMonth,
        redact,
      });
    } catch {
      showNotice(t(m.generateFailed), true);
    }
  }

  async function handleSaveTicketAnnotation(input: {
    ticketId: string;
    flippedNote: string;
    stampKind: LifeTicketStampKind;
  }) {
    await updateTicket.mutateAsync({
      flippedNote: input.flippedNote,
      redact,
      stampKind: input.stampKind,
      ticketId: input.ticketId,
    });
  }

  async function handleFlashbackAction(action: "skip" | "save_note") {
    const fb = overview.data?.slow_flashback;
    if (!fb) return;
    setNotice(null);
    try {
      await flashbackAction.mutateAsync({
        action,
        flashbackDate: overview.data?.reference_day,
        noteExcerpt: action === "save_note" ? fb.excerpt : undefined,
        sourceRef: fb.source_ref,
      });
      showNotice(
        action === "save_note"
          ? t(m.flashbackSavedToast)
          : t(m.flashbackSkippedToast),
      );
    } catch {
      showNotice(t(m.flashbackActionFailed), true);
    }
  }

  async function handleUndercurrentAction(
    experimentId: string,
    action: LifeUndercurrentActionKind,
  ) {
    setNotice(null);
    try {
      await undercurrentAction.mutateAsync({ action, experimentId });
    } catch {
      showNotice(t(m.undercurrentActionFailed), true);
    }
  }

  const data = overview.data;

  return (
    <LibrarySubpageShell
      backLabel={t(m.backToWiki)}
      backTo={`/t/${encodeURIComponent(tenantId)}/library/wiki`}
      subtitle={t(m.pageSubtitle)}
      title={t(m.pageTitle)}
    >
      <div className="life-alchemy-page">
        <div className="life-alchemy-toolbar">
          <div className="flex flex-wrap items-center gap-2">
            <label className="sr-only" htmlFor={monthInputId}>
              {t(m.monthInputLabel)}
            </label>
            <input
              aria-label={t(m.monthInputLabel)}
              className="life-alchemy-month-input tabular-nums"
              id={monthInputId}
              max={maxMonth}
              min={minMonth}
              onChange={(event) => setSelectedMonth(event.target.value)}
              type="month"
              value={selectedMonth}
            />
            <button
              className="life-alchemy-btn life-alchemy-btn--primary"
              disabled={generateTicket.isPending}
              onClick={() => void handleGenerateMonth()}
              type="button"
            >
              {generateTicket.isPending ? t(m.stampingMonth) : t(m.stampMonth)}
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              aria-pressed={redact}
              className={`life-alchemy-btn ${redact ? "life-alchemy-btn--ghost" : "life-alchemy-btn--warn"}`}
              data-testid="life-alchemy-redact-toggle"
              onClick={handleRedactionToggleClick}
              type="button"
            >
              {redact ? t(m.redactedOnLabel) : t(m.redactedOffLabel)}
            </button>
          </div>
        </div>

        {confirmingUnredact ? (
          <div
            aria-live="polite"
            className="life-alchemy-confirm-strip"
            data-testid="life-alchemy-unredact-confirm"
            role="region"
          >
            <div className="min-w-0 flex-1">
              <p className="life-alchemy-confirm-title">
                {t(m.unredactPromptTitle)}
              </p>
              <p className="life-alchemy-meta-note mt-1">
                {t(m.unredactPromptBody)}
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <button
                className="life-alchemy-btn life-alchemy-btn--ghost"
                onClick={() => setConfirmingUnredact(false)}
                type="button"
              >
                {t(m.unredactCancel)}
              </button>
              <button
                className="life-alchemy-btn life-alchemy-btn--primary"
                onClick={handleConfirmUnredact}
                type="button"
              >
                {t(m.unredactConfirm)}
              </button>
            </div>
          </div>
        ) : null}

        {notice ? (
          <p
            className={
              notice.isError
                ? "life-alchemy-inline-error"
                : "life-alchemy-inline-status"
            }
            role={notice.isError ? "alert" : "status"}
          >
            {notice.text}
          </p>
        ) : null}

        {overview.isPending && !data ? (
          <p className="life-alchemy-meta-note py-6" role="status">
            {t(m.loadingOverview)}
          </p>
        ) : overview.isError && !data ? (
          <div className="life-alchemy-undercurrent life-alchemy-undercurrent--quiet">
            <p className="life-alchemy-inline-error" role="alert">
              {t(m.overviewUnavailable)}
            </p>
            <button
              className="life-alchemy-btn life-alchemy-btn--ghost mt-3"
              onClick={() => void overview.refetch()}
              type="button"
            >
              {t(m.retryAction)}
            </button>
          </div>
        ) : data ? (
          <>
            {data.slow_flashback ? (
              <SlowFlashbackBanner
                flashback={data.slow_flashback}
                isPending={flashbackAction.isPending}
                onSaveToPocket={() => void handleFlashbackAction("save_note")}
                onSkip={() => void handleFlashbackAction("skip")}
                tenantId={tenantId}
              />
            ) : null}

            {data.sample_preview ? (
              <div
                className="life-alchemy-sample-note"
                data-testid="life-alchemy-sample-banner"
              >
                <span className="life-alchemy-pill life-alchemy-pill--accent">
                  {t(m.sampleBannerTitle)}
                </span>
                <p className="life-alchemy-meta-note min-w-0 flex-1">
                  {t(m.sampleBannerBody)}
                </p>
              </div>
            ) : null}

            <section aria-label={t(m.wallHeading)}>
              <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="life-alchemy-wall-heading">
                  {t(m.wallHeading)}
                </h2>
                <span className="life-alchemy-meta-note tabular-nums">
                  {data.sample_preview
                    ? t(m.wallSummarySample)
                    : t(m.wallSummary, { count: data.tickets.length })}
                </span>
              </div>

              <div
                className={`life-alchemy-wall-grid ${data.tickets.length === 1 ? "is-single" : ""}`}
              >
                {data.tickets.map((ticket) => (
                  <TicketStubCard
                    isSaving={updateTicket.isPending}
                    key={ticket.id}
                    onSaveAnnotation={handleSaveTicketAnnotation}
                    onStatusNotice={showNotice}
                    ticket={ticket}
                  />
                ))}
              </div>
            </section>

            <UndercurrentCard
              isPending={undercurrentAction.isPending}
              onAction={(experimentId, action) =>
                void handleUndercurrentAction(experimentId, action)
              }
              summary={data.undercurrent}
            />
          </>
        ) : null}
      </div>
    </LibrarySubpageShell>
  );
}
