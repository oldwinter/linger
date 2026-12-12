import {
  AiBrain01Icon,
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
  BellIcon,
  BellOffIcon,
  Building02Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Flag01Icon,
  Idea01Icon,
  Note01Icon,
  RefreshIcon,
  ShieldCheckIcon,
  Sun03Icon,
  Ticket02Icon,
} from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";
import { Link, useParams } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { dispatchOpenActionCenter } from "@/features/rooms/action-center/action-center-events";
import {
  needsYouInboxCount,
  normalizeNeedsYouInbox,
  useNeedsYouInbox,
} from "@/features/rooms/action-center/use-needs-you-inbox";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";

import { EditionAudioStrip } from "./edition-audio-strip";
import {
  editionSlotForDate,
  formatEditorialDate,
  formatMomentTime,
  resolveLocalEditionSlot,
} from "./moments-time";
import { personalPulseMessages as m } from "./personal-pulse.messages";
import { PersonalPulseNav } from "./personal-pulse-nav";
import {
  useMomentsEdition,
  useRecordMomentFeedback,
  type MomentsCategoryFilter,
  type PersonalMomentFeedbackAction,
  type PersonalMomentItem,
  type PersonalMomentsEditionSlot,
} from "./queries";

const FOCUS_ACCENT_BARS = [
  "bg-lake-500",
  "bg-acorn-500",
  "bg-rain-500",
] as const;

function editionLabel(slot: PersonalMomentsEditionSlot | undefined) {
  switch (slot) {
    case "morning":
      return m.editionMorning;
    case "midday":
      return m.editionMidday;
    case "evening":
      return m.editionEvening;
    case "late":
      return m.editionLate;
    default:
      return m.editionMorning;
  }
}

interface MomentFeedbackNotice {
  readonly isError: boolean;
  readonly text: string;
}

type PillTone = "danger" | "info" | "neutral" | "success" | "warning";

function proofBadgeTone(status: string): PillTone {
  switch (status) {
    case "verified":
    case "active":
    case "on_track":
      return "success";
    case "drifting":
    case "waiting":
    case "waiting_on_you":
    case "shadow":
      return "warning";
    case "in_progress":
    case "running":
      return "info";
    default:
      return "neutral";
  }
}

function localizeSourceLabel(
  raw: string,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  switch (raw) {
    case "Goal Contract":
      return t(m.sourceGoalContract);
    case "Work Items":
      return t(m.sourceWorkItems);
    case "Dreaming Rules":
      return t(m.sourceDreamingRules);
    case "Ideas Desk":
      return t(m.sourceIdeasDesk);
    case "Meetings":
      return t(m.sourceMeetings);
    case "Pocket Notes":
      return t(m.sourcePocketNotes);
    case "Life Alchemy":
      return t(m.sourceLifeAlchemy);
    default:
      return raw;
  }
}

function localizeFocusStatus(
  raw: string,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  switch (raw) {
    case "on_track":
      return t(m.focusStatusOnTrack);
    case "drifting":
      return t(m.focusStatusDrifting);
    case "waiting_on_you":
      return t(m.focusStatusWaiting);
    case "open":
      return t(m.focusStatusOpen);
    case "in_progress":
      return t(m.focusStatusInProgress);
    case "fresh_spark":
      return t(m.focusStatusFreshSpark);
    default:
      return raw.replace(/_/g, " ");
  }
}

function localizeEditionHeadline(
  edition: NonNullable<ReturnType<typeof useMomentsEdition>["data"]>,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  const { active_goals, fresh_ideas, verified_checkpoints } = edition.metrics;
  if (active_goals === 0 && fresh_ideas === 0 && edition.moments.length === 0) {
    return t(m.headlineQuiet);
  }
  if (active_goals > 0 && verified_checkpoints > 0) {
    if (active_goals === 1 && verified_checkpoints === 1) {
      return t(m.headlineGoalAndProofSingle);
    }
    if (active_goals === 1) {
      return t(m.headlineGoalSingleMoving, { proofs: verified_checkpoints });
    }
    return t(m.headlineGoalsMoving, {
      goals: active_goals,
      proofs: verified_checkpoints,
    });
  }
  if (fresh_ideas > 0) {
    return t(m.headlineSparksReady, {
      goals: active_goals,
      sparks: fresh_ideas,
    });
  }
  return t(m.headlineEditionUpdates, { count: edition.moments.length });
}

function localizeEditionNarration(
  edition: NonNullable<ReturnType<typeof useMomentsEdition>["data"]>,
  localSlot: PersonalMomentsEditionSlot,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  const base = t(m.narrationSummary, {
    contracts: edition.metrics.locked_contracts,
    edition: t(editionLabel(localSlot)),
    goals: edition.metrics.active_goals,
    rules: edition.metrics.active_proactive_rules,
    sparks: edition.metrics.fresh_ideas,
  });
  const top = edition.focus_priorities[0];
  return top
    ? `${base} ${t(m.narrationFocusLead, { title: top.title })}`
    : base;
}

export function MomentsPage() {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [category, setCategory] = useState<MomentsCategoryFilter>("all");
  const [expandedProofKeys, setExpandedProofKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [feedbackNotices, setFeedbackNotices] = useState<
    Readonly<Record<string, MomentFeedbackNotice>>
  >({});
  const [pendingFeedbackKeys, setPendingFeedbackKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());

  const editionQuery = useMomentsEdition(tenantId, category);
  const recordFeedback = useRecordMomentFeedback(tenantId);
  const needsYou = useNeedsYouInbox(tenantId, Boolean(tenantId));
  const pendingNeedsYouCount = useMemo(
    () => needsYouInboxCount(normalizeNeedsYouInbox(needsYou.data)),
    [needsYou.data],
  );

  const filterTabs: readonly SegmentedTab<MomentsCategoryFilter>[] = useMemo(
    () => [
      { id: "all", label: t(m.filterAllEdition) },
      { id: "agent_work", label: t(m.filterAgentWork) },
      { id: "goal_proof", label: t(m.filterGoalProof) },
      { id: "needs_you", label: t(m.filterNeedsYou) },
      { id: "reflections", label: t(m.filterReflections) },
    ],
    [t],
  );

  function toggleProof(key: string) {
    setExpandedProofKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  async function handleFeedback(
    item: PersonalMomentItem,
    action: PersonalMomentFeedbackAction,
  ) {
    setPendingFeedbackKeys((current) => {
      const next = new Set(current);
      next.add(item.key);
      return next;
    });
    try {
      const res = await recordFeedback.mutateAsync({
        action,
        momentKey: item.key,
        subjectTitle: item.title,
      });
      let confirmation = t(m.feedbackSavedAck);
      if (res.applied_rule_text) {
        confirmation = t(m.feedbackSavedRule, { rule: res.applied_rule_text });
      } else if (res.saved_to_pocket_note) {
        confirmation = t(m.feedbackSavedNote);
      }
      setFeedbackNotices((current) => ({
        ...current,
        [item.key]: { isError: false, text: confirmation },
      }));
    } catch {
      setFeedbackNotices((current) => ({
        ...current,
        [item.key]: { isError: true, text: t(m.feedbackFailed) },
      }));
    } finally {
      setPendingFeedbackKeys((current) => {
        const next = new Set(current);
        next.delete(item.key);
        return next;
      });
    }
  }

  const edition = editionQuery.data;
  const localEditionSlot = edition
    ? resolveLocalEditionSlot(edition.generated_at, edition.edition_slot)
    : editionSlotForDate(new Date());

  return (
    <main className="workspace-scrollbar flex min-h-0 flex-1 flex-col overflow-y-auto bg-app-surface">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-6 py-6 sm:px-8 sm:py-8">
        <PersonalPulseNav active="moments" tenantId={tenantId} />

        {/* Editorial Masthead */}
        <header className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                <Icon
                  className="text-muted-foreground"
                  icon={Sun03Icon}
                  size={13}
                />
                {t(editionLabel(localEditionSlot))}
              </span>
              {edition ? (
                <>
                  <span aria-hidden="true" className="text-border-hover">
                    ·
                  </span>
                  <span>
                    {formatEditorialDate(
                      edition.generated_at,
                      edition.reference_day,
                      locale,
                    )}
                  </span>
                </>
              ) : null}
            </div>

            <Button
              className="rounded-lg"
              loading={editionQuery.isFetching}
              onClick={() => void editionQuery.refetch()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {editionQuery.isFetching ? null : (
                <Icon icon={RefreshIcon} size={13} />
              )}
              {t(m.refresh)}
            </Button>
          </div>

          <div className="flex flex-col gap-5">
            <div className="max-w-3xl">
              <p className="text-xs font-medium text-muted-foreground">
                {t(m.momentsTitle)}
              </p>
              {editionQuery.isPending && !edition ? (
                <Skeleton className="mt-2 h-8 w-3/4 rounded-lg" />
              ) : (
                <h1 className="mt-1.5 font-slab text-2xl font-medium tracking-[-0.015em] text-foreground sm:text-[28px] sm:leading-[1.24]">
                  {edition
                    ? localizeEditionHeadline(edition, t)
                    : t(m.momentsTitle)}
                </h1>
              )}
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                {t(m.momentsSubtitle)}
              </p>
            </div>

            {edition ? (
              <EditionAudioStrip
                narration={localizeEditionNarration(
                  edition,
                  localEditionSlot,
                  t,
                )}
                tenantId={tenantId}
              />
            ) : null}

            {/* Architectural Stationery Telemetry Ledger */}
            {edition ? (
              <dl className="grid grid-cols-2 divide-y divide-border/70 border-y border-border sm:grid-cols-3 sm:divide-x sm:divide-y-0 lg:grid-cols-6">
                <LedgerMetric
                  label={t(m.metricActiveGoals)}
                  value={edition.metrics.active_goals}
                />
                <LedgerMetric
                  label={t(m.metricLockedContracts)}
                  value={edition.metrics.locked_contracts}
                />
                <LedgerMetric
                  label={t(m.metricVerifiedProofs)}
                  value={edition.metrics.verified_checkpoints}
                />
                <LedgerMetric
                  label={t(m.metricFreshIdeas)}
                  value={edition.metrics.fresh_ideas}
                />
                <LedgerMetric
                  label={t(m.metricCompletedWork)}
                  value={edition.metrics.completed_work_items}
                />
                <LedgerMetric
                  label={t(m.metricDreamingRules)}
                  value={edition.metrics.active_proactive_rules}
                />
              </dl>
            ) : null}
          </div>
        </header>

        {/* Live Needs-You Spotlight */}
        {pendingNeedsYouCount > 0 ? (
          <section
            aria-label={t(m.needsYouSpotlightTitle)}
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3"
          >
            <div className="flex items-center gap-3">
              <StatusPill tone="warning">
                {t(m.needsYouSpotlightTitle)}
              </StatusPill>
              <p className="text-sm text-foreground">
                {pendingNeedsYouCount === 1
                  ? t(m.needsYouSpotlightCountSingle)
                  : t(m.needsYouSpotlightCount, {
                      count: pendingNeedsYouCount,
                    })}
              </p>
            </div>
            <Button
              className="rounded-lg"
              onClick={() => dispatchOpenActionCenter("needs-you")}
              size="compact"
              tone="primary"
              type="button"
            >
              {t(m.needsYouOpenActionCenter)}
              <Icon icon={ArrowRight01Icon} size={13} />
            </Button>
          </section>
        ) : null}

        {/* Today's Top 3 Focus Strip */}
        <section aria-label={t(m.focusEyebrow)} className="flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-medium text-muted-foreground">
              {t(m.focusEyebrow)}
            </h2>
          </div>

          {editionQuery.isPending && !edition ? (
            <div className="grid gap-3 md:grid-cols-3">
              <Skeleton className="h-28 rounded-xl" />
              <Skeleton className="h-28 rounded-xl" />
              <Skeleton className="h-28 rounded-xl" />
            </div>
          ) : edition && edition.focus_priorities.length > 0 ? (
            <div className="grid gap-3 md:grid-cols-3">
              {edition.focus_priorities.map((item, idx) => (
                <Link
                  className="group relative flex flex-col justify-between gap-3 overflow-hidden rounded-xl border border-border bg-card p-4 transition-colors hover:border-border-hover hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  key={`${item.kind}-${item.rank}`}
                  to={
                    item.route_path ??
                    `/t/${encodeURIComponent(tenantId)}/goals`
                  }
                >
                  <span
                    aria-hidden="true"
                    className={`absolute inset-y-0 left-0 w-[3px] ${FOCUS_ACCENT_BARS[idx % FOCUS_ACCENT_BARS.length]}`}
                  />
                  <div className="flex items-start justify-between gap-2 pl-1">
                    <span className="font-mono text-[11px] font-medium text-muted-foreground">
                      0{item.rank}
                    </span>
                    <StatusPill tone={proofBadgeTone(item.status_label)}>
                      {localizeFocusStatus(item.status_label, t)}
                    </StatusPill>
                  </div>
                  <div className="pl-1">
                    <h3 className="text-[15px] font-medium leading-snug text-foreground group-hover:underline">
                      {item.title}
                    </h3>
                    <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                      {item.subtitle}
                    </p>
                  </div>
                </Link>
              ))}
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-muted/25 px-5 py-4">
              <div>
                <p className="text-sm font-medium text-foreground">
                  {t(m.focusEmptyTitle)}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t(m.focusEmptyBody)}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Link
                  className={buttonClassName({
                    className: "rounded-lg",
                    size: "compact",
                    tone: "secondary",
                  })}
                  to={`/t/${encodeURIComponent(tenantId)}/ideas`}
                >
                  <Icon icon={Idea01Icon} size={13} />
                  {t(m.momentsEmptyCtaIdeas)}
                </Link>
                <Link
                  className={buttonClassName({
                    className: "rounded-lg",
                    size: "compact",
                    tone: pendingNeedsYouCount > 0 ? "secondary" : "primary",
                  })}
                  to={`/t/${encodeURIComponent(tenantId)}/goals`}
                >
                  <Icon icon={Flag01Icon} size={13} />
                  {t(m.momentsEmptyCtaGoals)}
                </Link>
              </div>
            </div>
          )}
        </section>

        {/* Two-column Editorial Stream & Dreaming Margin */}
        <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_310px]">
          <section className="flex min-w-0 flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-sm font-medium text-foreground">
                {t(m.streamTitle)}
              </h2>
              <SegmentedTabs
                className="flex-wrap"
                items={filterTabs}
                label={t(m.streamTitle)}
                onChange={setCategory}
                value={category}
              />
            </div>

            {editionQuery.isError ? (
              <div
                className="flex flex-col items-start gap-3 rounded-xl border border-border bg-card p-5"
                role="alert"
              >
                <p className="text-sm text-destructive">{t(m.loadFailed)}</p>
                <Button
                  className="rounded-lg"
                  onClick={() => void editionQuery.refetch()}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(m.retry)}
                </Button>
              </div>
            ) : editionQuery.isPending && !edition ? (
              <div className="flex flex-col gap-3">
                <Skeleton className="h-36 rounded-xl" />
                <Skeleton className="h-36 rounded-xl" />
              </div>
            ) : edition && edition.moments.length > 0 ? (
              <ol className="flex flex-col gap-3">
                {edition.moments.map((item) => {
                  const proofOpen = expandedProofKeys.has(item.key);
                  const notice = feedbackNotices[item.key];
                  const isFeedbackPending = pendingFeedbackKeys.has(item.key);
                  return (
                    <li
                      className="rounded-xl border border-border bg-card p-4 transition-colors hover:border-border-hover"
                      key={item.key}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <StatusPill
                            tone={proofBadgeTone(
                              item.proof?.status ?? "neutral",
                            )}
                          >
                            {localizeSourceLabel(item.source_label, t)}
                          </StatusPill>
                          <span className="text-xs text-muted-foreground">
                            {formatMomentTime(item.timestamp, locale)}
                          </span>
                        </div>
                        {item.route_path ? (
                          <Link
                            className="inline-flex items-center gap-1 rounded text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            to={item.route_path}
                          >
                            {t(m.open)}
                            <Icon icon={ArrowRight01Icon} size={12} />
                          </Link>
                        ) : null}
                      </div>

                      <h3 className="mt-2.5 text-[15px] font-medium leading-snug text-foreground">
                        {item.title}
                      </h3>
                      <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                        {item.summary}
                      </p>

                      {/* Proof-of-Work Evidence Strip */}
                      {item.proof ? (
                        <div className="mt-3 rounded-lg border border-border/80 bg-muted/45 px-3 py-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2 text-xs">
                              <Icon
                                className="text-foreground/75"
                                icon={ShieldCheckIcon}
                                size={14}
                              />
                              <span className="font-medium text-foreground">
                                {item.proof.label}
                              </span>
                              {item.proof.digest ? (
                                <span className="rounded bg-card px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                                  {item.proof.digest}
                                </span>
                              ) : null}
                            </div>
                            {item.proof.detail ? (
                              <button
                                aria-expanded={proofOpen}
                                className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                onClick={() => toggleProof(item.key)}
                                type="button"
                              >
                                {t(proofOpen ? m.proofCollapse : m.proofExpand)}
                                <Icon
                                  icon={
                                    proofOpen ? ArrowUp01Icon : ArrowDown01Icon
                                  }
                                  size={12}
                                />
                              </button>
                            ) : null}
                          </div>
                          {proofOpen && item.proof.detail ? (
                            <p className="mt-2 border-t border-border/70 pt-2 text-xs leading-relaxed text-muted-foreground">
                              {item.proof.detail}
                            </p>
                          ) : null}
                        </div>
                      ) : null}

                      {/* Inline Preference Tuning Bar (Writes to Real Proactive Rules / Pocket Notes) */}
                      <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <FeedbackPill
                            active={item.feedback_action === "tell_sooner"}
                            disabled={isFeedbackPending}
                            icon={BellIcon}
                            label={t(m.feedbackTellSooner)}
                            onClick={() =>
                              void handleFeedback(item, "tell_sooner")
                            }
                          />
                          <FeedbackPill
                            active={item.feedback_action === "follow_up_later"}
                            disabled={isFeedbackPending}
                            icon={Clock01Icon}
                            label={t(m.feedbackLater)}
                            onClick={() =>
                              void handleFeedback(item, "follow_up_later")
                            }
                          />
                          <FeedbackPill
                            active={item.feedback_action === "stay_silent"}
                            disabled={isFeedbackPending}
                            icon={BellOffIcon}
                            label={t(m.feedbackSilent)}
                            onClick={() =>
                              void handleFeedback(item, "stay_silent")
                            }
                          />
                          <FeedbackPill
                            active={item.feedback_action === "keep_note"}
                            disabled={isFeedbackPending}
                            icon={Note01Icon}
                            label={t(m.feedbackKeepNote)}
                            onClick={() =>
                              void handleFeedback(item, "keep_note")
                            }
                          />
                        </div>
                        {notice ? (
                          <span
                            className={`inline-flex items-center gap-1 text-xs ${
                              notice.isError
                                ? "text-app-danger"
                                : "text-muted-foreground"
                            }`}
                            role={notice.isError ? "alert" : "status"}
                          >
                            <Icon
                              icon={
                                notice.isError
                                  ? AlertCircleIcon
                                  : CheckmarkCircle02Icon
                              }
                              size={13}
                            />
                            {notice.text}
                          </span>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ol>
            ) : (
              <div className="flex flex-col items-start gap-3 rounded-xl border border-border bg-muted/25 p-6">
                <p className="text-sm font-medium text-foreground">
                  {t(m.momentsEmptyTitle)}
                </p>
                <p className="max-w-lg text-sm leading-relaxed text-muted-foreground">
                  {t(m.momentsEmptyBody)}
                </p>
                {(edition?.focus_priorities.length ?? 0) > 0 ||
                category !== "all" ? (
                  <div className="flex flex-wrap gap-2 pt-1">
                    <Link
                      className={buttonClassName({
                        className: "rounded-lg",
                        size: "compact",
                        tone: "secondary",
                      })}
                      to={`/t/${encodeURIComponent(tenantId)}/ideas`}
                    >
                      <Icon icon={Idea01Icon} size={13} />
                      {t(m.momentsEmptyCtaIdeas)}
                    </Link>
                    <Link
                      className={buttonClassName({
                        className: "rounded-lg",
                        size: "compact",
                        tone: "secondary",
                      })}
                      to={`/t/${encodeURIComponent(tenantId)}/goals`}
                    >
                      <Icon icon={Flag01Icon} size={13} />
                      {t(m.momentsEmptyCtaGoals)}
                    </Link>
                  </div>
                ) : null}
              </div>
            )}
          </section>

          {/* Right Editorial Margin: Dreaming Rules + Flywheel Links */}
          <aside className="flex flex-col gap-4">
            <section className="rounded-xl border border-border bg-card p-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h2 className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                    <Icon icon={AiBrain01Icon} size={15} />
                    {t(m.dreamingSidebarTitle)}
                  </h2>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    {t(m.dreamingSidebarSubtitle)}
                  </p>
                </div>
              </div>

              {edition && edition.dreaming_rules.length > 0 ? (
                <ul className="mt-3.5 flex flex-col divide-y divide-border/70">
                  {edition.dreaming_rules.map((rule) => (
                    <li className="py-2.5 first:pt-0 last:pb-0" key={rule.id}>
                      <p className="text-xs leading-relaxed text-foreground">
                        {rule.text}
                      </p>
                      <div className="mt-1.5 flex items-center gap-1.5">
                        <StatusPill
                          tone={
                            rule.status === "active" ? "success" : "warning"
                          }
                        >
                          {t(
                            rule.status === "active"
                              ? m.dreamingRuleActive
                              : m.dreamingRuleShadow,
                          )}
                        </StatusPill>
                        <span className="text-[11px] text-muted-foreground">
                          {t(
                            rule.source === "user"
                              ? m.dreamingSourceUser
                              : m.dreamingSourceLearned,
                          )}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-3 rounded-lg bg-muted/60 p-3 text-xs leading-relaxed text-muted-foreground">
                  {t(m.dreamingEmpty)}
                </p>
              )}

              <div className="mt-3 border-t border-border/70 pt-3">
                <Link
                  className="inline-flex items-center gap-1 rounded text-xs font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  to={`/t/${encodeURIComponent(tenantId)}/settings/general`}
                >
                  {t(m.manageRulesLink)}
                  <Icon icon={ArrowRight01Icon} size={12} />
                </Link>
              </div>
            </section>

            <section className="rounded-xl border border-border bg-card p-4">
              <h2 className="text-xs font-medium tracking-wide text-muted-foreground">
                {t(m.flywheelSidebarTitle)}
              </h2>
              <nav className="mt-2.5 flex flex-col gap-1">
                <MarginLink
                  icon={Idea01Icon}
                  label={t(m.flywheelLinkIdeas)}
                  to={`/t/${encodeURIComponent(tenantId)}/ideas`}
                />
                <MarginLink
                  icon={Flag01Icon}
                  label={t(m.flywheelLinkGoals)}
                  to={`/t/${encodeURIComponent(tenantId)}/goals`}
                />
                <MarginLink
                  icon={Ticket02Icon}
                  label={t(m.flywheelLinkAlchemy)}
                  to={`/t/${encodeURIComponent(tenantId)}/library/life-alchemy`}
                />
                <MarginLink
                  icon={Building02Icon}
                  label={t(m.flywheelLinkStudio)}
                  to={`/t/${encodeURIComponent(tenantId)}/studio`}
                />
              </nav>
            </section>
          </aside>
        </div>
      </div>
    </main>
  );
}

function LedgerMetric({
  label,
  value,
}: {
  readonly label: string;
  readonly value: number;
}) {
  return (
    <div className="flex flex-col gap-1.5 px-4 py-3 first:pl-0">
      <dt className="truncate text-xs text-muted-foreground">{label}</dt>
      <dd className="text-[22px] leading-none font-medium tracking-[-0.02em] tabular-nums text-foreground">
        {value}
      </dd>
    </div>
  );
}

function FeedbackPill({
  active,
  disabled,
  icon,
  label,
  onClick,
}: {
  readonly active: boolean;
  readonly disabled: boolean;
  readonly icon: typeof BellIcon;
  readonly label: string;
  readonly onClick: () => void;
}) {
  return (
    <button
      aria-pressed={active}
      className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${
        active
          ? "border-foreground bg-foreground text-background"
          : "border-border bg-muted/50 text-muted-foreground hover:border-border-hover hover:bg-muted hover:text-foreground"
      }`}
      disabled={disabled}
      onClick={onClick}
      type="button"
    >
      <Icon icon={icon} size={12} />
      {label}
    </button>
  );
}

function MarginLink({
  icon,
  label,
  to,
}: {
  readonly icon: typeof Idea01Icon;
  readonly label: string;
  readonly to: string;
}) {
  return (
    <Link
      className="flex items-center justify-between rounded-lg px-2.5 py-2 text-xs font-medium text-foreground transition-colors hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      to={to}
    >
      <span className="inline-flex items-center gap-2">
        <Icon className="text-muted-foreground" icon={icon} size={14} />
        {label}
      </span>
      <Icon
        className="text-muted-foreground"
        icon={ArrowRight01Icon}
        size={12}
      />
    </Link>
  );
}
