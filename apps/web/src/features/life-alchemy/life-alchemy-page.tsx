import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  SidebarLeftIcon,
} from "@hugeicons/core-free-icons";
import {
  Suspense,
  lazy,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { SubpageHeader } from "@/components/ui/subpage-header";
import { libraryMessages } from "@/features/library/library.messages";
import { librarySubpagesMessages } from "@/features/library/library-subpages.messages";
import {
  WORKSPACE_TREE_ID,
  useWorkspaceTree,
} from "@/features/library/workspace-tree";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { formatLocale } from "@/i18n/language";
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

const LazySundayZineSection = lazy(async () => ({
  default: (await import("./sunday-zine-section")).SundayZineSection,
}));

const SELECTABLE_MONTH_COUNT = 36;

function recentSelectableMonthKeys(): string[] {
  const now = new Date();
  const baseYear = now.getUTCFullYear();
  const baseMonth = now.getUTCMonth();
  return Array.from({ length: SELECTABLE_MONTH_COUNT }, (_, offset) => {
    const date = new Date(Date.UTC(baseYear, baseMonth - offset, 1));
    const y = date.getUTCFullYear();
    const mo = String(date.getUTCMonth() + 1).padStart(2, "0");
    return `${y}-${mo}`;
  });
}

function formatMonthLabel(monthKey: string, locale: string): string {
  const match = /^(\d{4})-(\d{2})$/u.exec(monthKey);
  if (!match) return monthKey;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1));
  try {
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      timeZone: "UTC",
      year: "numeric",
    }).format(date);
  } catch {
    return monthKey;
  }
}

function mutedExperimentStorageKey(tenantId: string): string {
  return `lingerx:life-alchemy:muted-undercurrent:${tenantId}`;
}

function readMutedExperimentId(tenantId: string): string | null {
  try {
    return window.localStorage.getItem(mutedExperimentStorageKey(tenantId));
  } catch {
    return null;
  }
}

function writeMutedExperimentId(tenantId: string, experimentId: string | null) {
  try {
    const key = mutedExperimentStorageKey(tenantId);
    if (experimentId) {
      window.localStorage.setItem(key, experimentId);
    } else {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage quota or restricted-mode errors.
  }
}

/**
 * Lazy-loaded Life Waste Alchemy page ("#05" light edition):
 * - Monthly perforated receipt ticket-stub wall (default strong redaction)
 * - Single quiet cross-time slow flashback card
 * - Silent 14-day undercurrent observation (zero streaks, zero red dots)
 */
export function LifeAlchemyPage() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  return <LifeAlchemyPageContent key={tenantId} tenantId={tenantId} />;
}

function LifeAlchemyPageContent({ tenantId }: { readonly tenantId: string }) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const location = useLocation();
  const workspaceTree = useWorkspaceTree();
  const monthInputId = useId();
  const activeScopeRef = useRef(tenantId);
  const scopeSeqRef = useRef(0);
  const generateSeqRef = useRef(0);
  const flashbackSeqRef = useRef(0);
  const undercurrentSeqRef = useRef(0);

  useEffect(() => {
    activeScopeRef.current = tenantId;
    scopeSeqRef.current += 1;
    return () => {
      activeScopeRef.current = "";
      scopeSeqRef.current += 1;
    };
  }, [tenantId]);

  const selectableMonths = useMemo(() => recentSelectableMonthKeys(), []);
  const maxMonth = selectableMonths[0]!;
  const [selectedMonth, setSelectedMonth] = useState(maxMonth);
  const [savingTicketId, setSavingTicketId] = useState<string | null>(null);
  const [mutedExperiment, setMutedExperiment] = useState<{
    experimentId: string | null;
    tenantId: string;
  }>(() => ({
    experimentId: readMutedExperimentId(tenantId),
    tenantId,
  }));
  const mutedExperimentId =
    mutedExperiment.tenantId === tenantId
      ? mutedExperiment.experimentId
      : readMutedExperimentId(tenantId);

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
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    const reqSeq = ++generateSeqRef.current;
    const isStale = () =>
      activeScopeRef.current !== reqScope ||
      scopeSeqRef.current !== scopeSeq ||
      generateSeqRef.current !== reqSeq;
    setNotice(null);
    try {
      await generateTicket.mutateAsync({
        monthKey: selectedMonth || maxMonth,
        redact,
      });
    } catch {
      if (isStale()) return;
      showNotice(t(m.generateFailed), true);
    }
  }

  async function handleSaveTicketAnnotation(input: {
    ticketId: string;
    flippedNote?: string;
    stampKind: LifeTicketStampKind;
  }) {
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    const isScopeStale = () =>
      activeScopeRef.current !== reqScope || scopeSeqRef.current !== scopeSeq;
    setSavingTicketId(input.ticketId);
    try {
      await updateTicket.mutateAsync({
        flippedNote: input.flippedNote,
        redact,
        stampKind: input.stampKind,
        ticketId: input.ticketId,
      });
    } finally {
      if (!isScopeStale()) {
        setSavingTicketId((current) =>
          current === input.ticketId ? null : current,
        );
      }
    }
  }

  async function handleFlashbackAction(action: "skip" | "save_note") {
    const fb = overview.data?.slow_flashback;
    if (!fb) return;
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    const reqSeq = ++flashbackSeqRef.current;
    const isStale = () =>
      activeScopeRef.current !== reqScope ||
      scopeSeqRef.current !== scopeSeq ||
      flashbackSeqRef.current !== reqSeq;
    setNotice(null);
    try {
      await flashbackAction.mutateAsync({
        action,
        flashbackDate: overview.data?.reference_day,
        noteExcerpt: action === "save_note" ? fb.excerpt : undefined,
        sourceRef: fb.source_ref,
      });
      if (isStale()) return;
      showNotice(
        action === "save_note"
          ? t(m.flashbackSavedToast)
          : t(m.flashbackSkippedToast),
      );
    } catch {
      if (isStale()) return;
      showNotice(t(m.flashbackActionFailed), true);
    }
  }

  async function handleUndercurrentAction(
    experimentId: string,
    action: LifeUndercurrentActionKind,
  ) {
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    const reqSeq = ++undercurrentSeqRef.current;
    const isStale = () =>
      activeScopeRef.current !== reqScope ||
      scopeSeqRef.current !== scopeSeq ||
      undercurrentSeqRef.current !== reqSeq;
    setNotice(null);
    try {
      await undercurrentAction.mutateAsync({ action, experimentId });
      if (isStale()) return;
      const nextMutedId = action === "mute" ? experimentId : null;
      writeMutedExperimentId(reqScope, nextMutedId);
      setMutedExperiment({ experimentId: nextMutedId, tenantId: reqScope });
    } catch {
      if (isStale()) return;
      showNotice(t(m.undercurrentActionFailed), true);
    }
  }

  const data = overview.data;
  const isLibraryRoute =
    location.pathname.includes("/library/") &&
    !location.pathname.includes("/library/wiki/");
  const encodedTenantId = encodeURIComponent(tenantId);
  const backTo = isLibraryRoute
    ? `/t/${encodedTenantId}/library`
    : `/t/${encodedTenantId}/library/wiki`;
  const backLabel = isLibraryRoute
    ? t(libraryMessages.backToLibrary)
    : t(m.backToWiki);
  const selectedMonthIndex = selectableMonths.indexOf(selectedMonth);
  const canStepOlder =
    selectedMonthIndex >= 0 && selectedMonthIndex < selectableMonths.length - 1;
  const canStepNewer = selectedMonthIndex > 0;

  return (
    <main className="workspace-content-viewport workspace-scrollbar min-h-0 min-w-0 flex-1 overflow-y-auto bg-app-canvas">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-6 py-6 sm:py-8">
        <SubpageHeader
          backLabel={backLabel}
          backTo={backTo}
          className="border-b border-border/60 pb-5"
          description={t(m.pageSubtitle)}
          leading={
            workspaceTree.hasList ? (
              <Button
                aria-controls={WORKSPACE_TREE_ID}
                aria-expanded={workspaceTree.open}
                aria-label={t(librarySubpagesMessages.openLibraryPages)}
                className="sm:hidden"
                onClick={() => workspaceTree.setOpen(true)}
                size="icon"
                title={t(librarySubpagesMessages.libraryPagesTitle)}
                tone="ghost"
              >
                <Icon icon={SidebarLeftIcon} size={16} />
              </Button>
            ) : undefined
          }
          title={t(m.pageTitle)}
        />
        <div className="life-alchemy-page">
          <div className="life-alchemy-toolbar">
            <div className="flex flex-wrap items-center gap-2">
              <label className="sr-only" htmlFor={monthInputId}>
                {t(m.monthInputLabel)}
              </label>
              <div className="inline-flex h-9 items-center rounded-lg border border-border bg-card p-0.5">
                <button
                  aria-label={t(m.previousMonth)}
                  className="inline-flex h-full w-7 shrink-0 items-center justify-center rounded-md text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-45 motion-reduce:transition-none"
                  disabled={!canStepOlder || generateTicket.isPending}
                  onClick={() => {
                    const older = selectableMonths[selectedMonthIndex + 1];
                    if (older) setSelectedMonth(older);
                  }}
                  type="button"
                >
                  <Icon icon={ArrowLeft01Icon} size={14} />
                </button>
                <span
                  aria-hidden="true"
                  className="mx-0.5 h-4 w-px shrink-0 bg-border"
                />
                <Select
                  aria-label={t(m.monthInputLabel)}
                  className="h-full min-h-0 min-w-36 rounded-md border-0 bg-transparent px-2.5 text-xs font-medium tabular-nums"
                  disabled={generateTicket.isPending}
                  id={monthInputId}
                  onValueChange={setSelectedMonth}
                  value={selectedMonth}
                >
                  {selectableMonths.map((month) => (
                    <SelectItem key={month} value={month}>
                      {formatMonthLabel(month, locale)}
                    </SelectItem>
                  ))}
                </Select>
                <span
                  aria-hidden="true"
                  className="mx-0.5 h-4 w-px shrink-0 bg-border"
                />
                <button
                  aria-label={t(m.nextMonth)}
                  className="inline-flex h-full w-7 shrink-0 items-center justify-center rounded-md text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-45 motion-reduce:transition-none"
                  disabled={!canStepNewer || generateTicket.isPending}
                  onClick={() => {
                    const newer = selectableMonths[selectedMonthIndex - 1];
                    if (newer) setSelectedMonth(newer);
                  }}
                  type="button"
                >
                  <Icon icon={ArrowRight01Icon} size={14} />
                </button>
              </div>
              <button
                className="life-alchemy-btn life-alchemy-btn--primary"
                data-voice-risk="never"
                disabled={generateTicket.isPending}
                onClick={() => void handleGenerateMonth()}
                type="button"
              >
                {generateTicket.isPending
                  ? t(m.stampingMonth)
                  : t(m.stampMonth)}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                aria-pressed={redact}
                className={`life-alchemy-btn ${redact ? "life-alchemy-btn--ghost" : "life-alchemy-btn--warn"}`}
                data-testid="life-alchemy-redact-toggle"
                data-voice-risk={redact ? "never" : undefined}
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
                  data-voice-risk="never"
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
                      : t(m.wallSummary, {
                          count: Array.isArray(data.tickets)
                            ? data.tickets.length
                            : 0,
                        })}
                  </span>
                </div>

                <div
                  className={`life-alchemy-wall-grid ${(Array.isArray(data.tickets) ? data.tickets.length : 0) === 1 ? "is-single" : ""}`}
                >
                  {(Array.isArray(data.tickets) ? data.tickets : []).map(
                    (ticket) => (
                      <TicketStubCard
                        isSaving={savingTicketId === ticket.id}
                        key={ticket.id}
                        onSaveAnnotation={handleSaveTicketAnnotation}
                        onStatusNotice={showNotice}
                        ticket={ticket}
                      />
                    ),
                  )}
                </div>
              </section>

              {data.undercurrent ? (
                <UndercurrentCard
                  isPending={undercurrentAction.isPending}
                  onAction={(experimentId, action) =>
                    void handleUndercurrentAction(experimentId, action)
                  }
                  restoreExperimentId={
                    data.undercurrent.muted_experiment_id ??
                    data.undercurrent.experiment?.id ??
                    mutedExperimentId ??
                    undefined
                  }
                  summary={data.undercurrent}
                />
              ) : null}
            </>
          ) : null}

          <Suspense
            fallback={
              <p className="life-alchemy-meta-note py-4" role="status">
                {t(m.sundayZineLoading)}
              </p>
            }
          >
            <LazySundayZineSection
              referenceDay={data?.reference_day}
              tenantId={tenantId}
              tickets={Array.isArray(data?.tickets) ? data.tickets : []}
            />
          </Suspense>
        </div>
      </div>
    </main>
  );
}
