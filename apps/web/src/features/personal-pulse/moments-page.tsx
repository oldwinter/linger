import {
  AiBrain01Icon,
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
  BellIcon,
  BellOffIcon,
  Building02Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Flag01Icon,
  Idea01Icon,
  MoreHorizontalIcon,
  Note01Icon,
  RefreshIcon,
  ShieldCheckIcon,
  Sun03Icon,
  Tick02Icon,
  Ticket02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import {
  EXPERIMENTAL_FEATURES,
  type ExperimentalFeatureId,
} from "@/features/labs/experimental-features";
import { useExperimentalFeaturesControl } from "@/features/labs/use-labs";
import { dispatchOpenActionCenter } from "@/features/rooms/action-center/action-center-events";
import {
  needsYouInboxCount,
  normalizeNeedsYouInbox,
  useNeedsYouInbox,
} from "@/features/rooms/action-center/use-needs-you-inbox";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { dayKey } from "@/lib/date-format";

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
  useMarkMomentsSeen,
  useMomentsEdition,
  useRecordMomentFeedback,
  useRefreshMomentsEdition,
  type MomentsCategoryFilter,
  type PersonalMomentFeedbackAction,
  type PersonalMomentItem,
  type PersonalMomentsEdition,
  type PersonalMomentsEditionSlot,
} from "./queries";

function shiftDayKey(rawDay: string, deltaDays: number): string {
  const parts = rawDay.split("-").map(Number);
  const year = parts[0] ?? new Date().getFullYear();
  const month = (parts[1] ?? 1) - 1;
  const day = parts[2] ?? 1;
  const d = new Date(year, month, day + deltaDays);
  return dayKey(d);
}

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
  readonly action?: PersonalMomentFeedbackAction;
  readonly canPromoteRule?: boolean;
  readonly isError: boolean;
  readonly subjectTitle?: string;
  readonly text: string;
}

type PillTone = "danger" | "info" | "neutral" | "success" | "warning";

function proofBadgeTone(status: string): PillTone {
  switch (status) {
    case "verified":
    case "active":
    case "on_track":
      return "success";
    case "failed":
      return "danger";
    case "drifting":
    case "waiting":
    case "waiting_on_you":
    case "waiting_for_approval":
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
  raw: string | null | undefined,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  const value = typeof raw === "string" ? raw : "";
  switch (value) {
    case "Goal Contract":
    case "Goals":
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
    case "life_alchemy":
      return t(m.sourceLifeAlchemy);
    case "Personal Wiki":
    case "personal_wiki":
    case "wiki_proposals":
      return t(m.sourcePersonalWiki);
    case "Conversations":
    case "conversations":
      return t(m.sourceConversations);
    case "Documents":
    case "documents":
      return t(m.sourceDocuments);
    case "Automations":
    case "automations":
      return t(m.sourceAutomations);
    default:
      return value;
  }
}

const DAYS_OBSERVED_PROOF_RE = /^(\d+)\s*\/\s*(\d+)\s+days?\s+observed$/i;
const CONTRACT_REV_PROOF_RE = /^Contract\s+rev\s+#(\d+)$/i;
const TASK_COMPLETED_PROOF_RE = /^Task\s+#(\d+)\s+completed$/i;
const TASK_NUMBER_PROOF_RE = /^Task\s+#(\d+)$/i;
const PROGRESS_PERCENT_PROOF_RE = /^(\d+)%\s+complete$/i;
const SIGNAL_FIT_PROOF_RE = /^(\d+)%\s+signal\s+fit$/i;

function localizeProofLabel(
  raw: string | null | undefined,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return "";
  const observedMatch = DAYS_OBSERVED_PROOF_RE.exec(value);
  if (observedMatch) {
    return t(m.proofDaysObserved, {
      observed: observedMatch[1]!,
      required: observedMatch[2]!,
    });
  }
  const contractMatch = CONTRACT_REV_PROOF_RE.exec(value);
  if (contractMatch) {
    return t(m.proofContractRev, { revision: contractMatch[1]! });
  }
  const taskCompletedMatch = TASK_COMPLETED_PROOF_RE.exec(value);
  if (taskCompletedMatch) {
    return t(m.proofTaskCompleted, { number: taskCompletedMatch[1]! });
  }
  const taskNumMatch = TASK_NUMBER_PROOF_RE.exec(value);
  if (taskNumMatch) {
    return t(m.proofTaskNumber, { number: taskNumMatch[1]! });
  }
  const progressMatch = PROGRESS_PERCENT_PROOF_RE.exec(value);
  if (progressMatch) {
    return t(m.proofProgressPercent, { percent: progressMatch[1]! });
  }
  const signalFitMatch = SIGNAL_FIT_PROOF_RE.exec(value);
  if (signalFitMatch) {
    return t(m.proofSignalFit, { score: signalFitMatch[1]! });
  }
  switch (value) {
    case "Local transcript":
      return t(m.proofLocalTranscript);
    case "Local scratchpad":
      return t(m.proofLocalScratchpad);
    case "Pending wiki review":
      return t(m.proofPendingWikiReview);
    case "Run failed":
      return t(m.proofRunFailed);
    case "Run succeeded":
      return t(m.proofRunSucceeded);
    case "Recent discussion":
      return t(m.proofRecentDiscussion);
    default:
      return value;
  }
}

function editionMatchesLanguage(
  editionLocale: string | null | undefined,
  language: string,
): boolean {
  if (typeof editionLocale !== "string" || !editionLocale.trim()) {
    return false;
  }
  const normalizedEdition = editionLocale.trim().toLowerCase();
  const normalizedLanguage = language.trim().toLowerCase();
  return (
    normalizedEdition.startsWith("zh") === normalizedLanguage.startsWith("zh")
  );
}

function experimentalFeatureForRoutePath(
  routePath: string | null | undefined,
): ExperimentalFeatureId | undefined {
  if (!routePath) return undefined;
  const pathOnly = routePath.split(/[?#]/, 1)[0] ?? "";
  const tenantRelative = pathOnly.replace(/^\/t\/[^/]+/, "");
  if (
    tenantRelative === "/library/life-alchemy" ||
    tenantRelative.startsWith("/library/life-alchemy/") ||
    tenantRelative === "/wiki/life-alchemy" ||
    tenantRelative.startsWith("/wiki/life-alchemy/")
  ) {
    return "life-alchemy";
  }
  for (const feature of EXPERIMENTAL_FEATURES) {
    if (!feature.routeSuffix) continue;
    if (
      tenantRelative === feature.routeSuffix ||
      tenantRelative.startsWith(`${feature.routeSuffix}/`)
    ) {
      return feature.id;
    }
  }
  return undefined;
}

function localizeFocusStatus(
  raw: string | null | undefined,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  const value = typeof raw === "string" ? raw : "";
  switch (value) {
    case "on_track":
      return t(m.focusStatusOnTrack);
    case "drifting":
      return t(m.focusStatusDrifting);
    case "waiting":
    case "waiting_on_you":
      return t(m.focusStatusWaiting);
    case "open":
      return t(m.focusStatusOpen);
    case "in_progress":
      return t(m.focusStatusInProgress);
    case "failed":
      return t(m.focusStatusFailed);
    case "waiting_for_approval":
      return t(m.focusStatusWaitingApproval);
    case "fresh_spark":
      return t(m.focusStatusFreshSpark);
    default:
      return value.replace(/_/g, " ");
  }
}

function safeMetricCount(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function safeEditionMetrics(
  metrics: Partial<PersonalMomentsEdition["metrics"]> | null | undefined,
) {
  return {
    active_goals: safeMetricCount(metrics?.active_goals),
    active_proactive_rules: safeMetricCount(metrics?.active_proactive_rules),
    completed_work_items: safeMetricCount(metrics?.completed_work_items),
    fresh_ideas: safeMetricCount(metrics?.fresh_ideas),
    locked_contracts: safeMetricCount(metrics?.locked_contracts),
    verified_checkpoints: safeMetricCount(metrics?.verified_checkpoints),
  };
}

function localizeEditionHeadline(
  edition: NonNullable<ReturnType<typeof useMomentsEdition>["data"]>,
  language: string,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  const serverHeadline =
    typeof edition.headline === "string" ? edition.headline.trim() : "";
  if (serverHeadline && editionMatchesLanguage(edition.locale, language)) {
    return serverHeadline;
  }
  const momentsList = Array.isArray(edition.moments) ? edition.moments : [];
  const { active_goals, fresh_ideas, verified_checkpoints } =
    safeEditionMetrics(edition.metrics);
  if (active_goals === 0 && fresh_ideas === 0 && momentsList.length === 0) {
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
  return t(m.headlineEditionUpdates, { count: momentsList.length });
}

function localizeEditionNarration(
  edition: NonNullable<ReturnType<typeof useMomentsEdition>["data"]>,
  localSlot: PersonalMomentsEditionSlot,
  pendingNeedsYouCount: number,
  language: string,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  const serverNarration =
    typeof edition.summary_narration === "string"
      ? edition.summary_narration.trim()
      : "";
  if (serverNarration && editionMatchesLanguage(edition.locale, language)) {
    return serverNarration;
  }
  const metrics = safeEditionMetrics(edition.metrics);
  const parts = [
    t(m.narrationSummary, {
      contracts: metrics.locked_contracts,
      edition: t(editionLabel(localSlot)),
      goals: metrics.active_goals,
      rules: metrics.active_proactive_rules,
      sparks: metrics.fresh_ideas,
    }),
  ];
  if (pendingNeedsYouCount > 0) {
    parts.push(t(m.narrationNeedsYou, { count: pendingNeedsYouCount }));
  }
  const top = Array.isArray(edition.focus_priorities)
    ? edition.focus_priorities[0]
    : undefined;
  if (top?.title) {
    parts.push(t(m.narrationFocusLead, { title: top.title }));
  }
  const latest = Array.isArray(edition.moments)
    ? edition.moments[0]
    : undefined;
  if (latest?.title) {
    parts.push(t(m.narrationLatestMoment, { title: latest.title }));
  }
  return parts.join(" ");
}

export function MomentsPage() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  return <MomentsPageContent key={tenantId} tenantId={tenantId} />;
}

function MomentsPageContent({ tenantId }: { readonly tenantId: string }) {
  const { language, t } = useTranslation();
  const labs = useExperimentalFeaturesControl();
  const lifeAlchemyEnabled = labs.isEffectiveEnabled("life-alchemy");
  const liveStudioEnabled = labs.isEffectiveEnabled("live-studio");
  const canOpenRoutePath = (routePath: string | null | undefined): boolean => {
    if (!routePath) return false;
    const requiredLab = experimentalFeatureForRoutePath(routePath);
    return !requiredLab || labs.isEffectiveEnabled(requiredLab);
  };
  const locale = formatLocale(language);
  const activeScopeRef = useRef(tenantId);
  const scopeSeqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const markSeenSeqRef = useRef(0);
  const refreshInFlightRef = useRef(false);
  const markReadInFlightRef = useRef(false);
  const feedbackInFlightKeysRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const feedbackInFlightKeys = feedbackInFlightKeysRef.current;
    activeScopeRef.current = tenantId;
    scopeSeqRef.current += 1;
    refreshInFlightRef.current = false;
    markReadInFlightRef.current = false;
    feedbackInFlightKeys.clear();
    return () => {
      activeScopeRef.current = "";
      scopeSeqRef.current += 1;
      refreshInFlightRef.current = false;
      markReadInFlightRef.current = false;
      feedbackInFlightKeys.clear();
    };
  }, [tenantId]);
  const todayStr = dayKey(new Date());
  const [selectedDay, setSelectedDay] = useState<string>(todayStr);
  const [includeHidden, setIncludeHidden] = useState(false);
  const [category, setCategory] = useState<MomentsCategoryFilter>("all");
  const [expandedProofKeys, setExpandedProofKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [feedbackNotices, setFeedbackNotices] = useState<
    Readonly<Record<string, MomentFeedbackNotice>>
  >({});
  const [promotingRuleKey, setPromotingRuleKey] = useState<string | null>(null);
  const [promoteRuleDraft, setPromoteRuleDraft] = useState("");
  const [pendingFeedbackKeys, setPendingFeedbackKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [markSeenError, setMarkSeenError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const isViewingToday = selectedDay >= todayStr;
  const editionQuery = useMomentsEdition(
    tenantId,
    category,
    selectedDay,
    includeHidden,
  );
  const refreshMoments = useRefreshMomentsEdition(tenantId);
  const markMomentsSeen = useMarkMomentsSeen(tenantId);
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
    options?: { promoteToRule?: boolean; ruleText?: string },
  ) {
    const momentKey = item.key;
    if (feedbackInFlightKeysRef.current.has(momentKey)) return;
    feedbackInFlightKeysRef.current.add(momentKey);
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    const isScopeStale = () =>
      activeScopeRef.current !== reqScope || scopeSeqRef.current !== scopeSeq;
    setPendingFeedbackKeys((current) => {
      const next = new Set(current);
      next.add(momentKey);
      return next;
    });
    try {
      const res = await recordFeedback.mutateAsync({
        action,
        momentKey,
        momentKind: item.kind,
        promoteToRule: options?.promoteToRule,
        ruleText: options?.ruleText,
        subjectTitle: item.title,
      });
      if (isScopeStale()) return;
      let confirmation = t(m.feedbackSavedAck);
      let canPromoteRule = false;
      if (res?.applied_rule_text) {
        confirmation = t(m.feedbackSavedRule, { rule: res.applied_rule_text });
      } else if (res?.saved_to_pocket_note) {
        confirmation = t(m.feedbackSavedNote);
      } else if (action === "follow_up_later") {
        confirmation = t(m.feedbackSnoozed, { hours: 8 });
        canPromoteRule = true;
      } else if (action === "stay_silent") {
        confirmation = t(m.feedbackMuted);
        canPromoteRule = true;
      } else if (action === "tell_sooner" && res?.recorded_clue) {
        confirmation = t(m.feedbackClueLogged);
        canPromoteRule = true;
      }
      setFeedbackNotices((current) => ({
        ...current,
        [momentKey]: {
          action,
          canPromoteRule,
          isError: false,
          subjectTitle: item.title,
          text: confirmation,
        },
      }));
      if (options?.promoteToRule) {
        setPromotingRuleKey(null);
        setPromoteRuleDraft("");
      }
    } catch {
      if (isScopeStale()) return;
      setFeedbackNotices((current) => ({
        ...current,
        [momentKey]: { isError: true, text: t(m.feedbackFailed) },
      }));
    } finally {
      if (!isScopeStale()) {
        feedbackInFlightKeysRef.current.delete(momentKey);
        setPendingFeedbackKeys((current) => {
          const next = new Set(current);
          next.delete(momentKey);
          return next;
        });
      }
    }
  }

  async function handleMarkEditionRead() {
    if (markReadInFlightRef.current) return;
    markReadInFlightRef.current = true;
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    const reqSeq = ++markSeenSeqRef.current;
    const isStale = () =>
      activeScopeRef.current !== reqScope ||
      scopeSeqRef.current !== scopeSeq ||
      markSeenSeqRef.current !== reqSeq;
    setMarkSeenError(null);
    try {
      await markMomentsSeen.mutateAsync();
    } catch {
      if (isStale()) return;
      const message = t(m.feedbackFailed);
      setMarkSeenError(message);
      showToast({ message, tone: "danger" });
    } finally {
      if (!isStale()) {
        markReadInFlightRef.current = false;
      }
    }
  }

  async function handleRefreshEdition() {
    if (refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    const reqSeq = ++refreshSeqRef.current;
    const isStale = () =>
      activeScopeRef.current !== reqScope ||
      scopeSeqRef.current !== scopeSeq ||
      refreshSeqRef.current !== reqSeq;
    setRefreshError(null);
    try {
      await refreshMoments.mutateAsync({
        category,
        day: selectedDay,
        includeHidden,
        locale: language,
      });
    } catch {
      if (isStale()) return;
      const message = t(m.momentsRefreshFailed);
      setRefreshError(message);
      showToast({ message, tone: "danger" });
    } finally {
      if (!isStale()) {
        refreshInFlightRef.current = false;
      }
    }
  }

  const edition = editionQuery.data;
  const editionMetrics = safeEditionMetrics(edition?.metrics);
  const editionHighlights =
    edition &&
    Array.isArray(edition.highlights) &&
    (!edition.locale || editionMatchesLanguage(edition.locale, language))
      ? edition.highlights
          .filter(
            (line): line is string =>
              typeof line === "string" && line.trim().length > 0,
          )
          .slice(0, 3)
      : [];
  const focusPriorities = Array.isArray(edition?.focus_priorities)
    ? edition.focus_priorities.filter(
        (item): item is NonNullable<typeof item> => Boolean(item),
      )
    : [];
  const momentsList = Array.isArray(edition?.moments)
    ? edition.moments.filter((item): item is NonNullable<typeof item> =>
        Boolean(item),
      )
    : [];
  const dreamingRules = Array.isArray(edition?.dreaming_rules)
    ? edition.dreaming_rules.filter((rule): rule is NonNullable<typeof rule> =>
        Boolean(rule),
      )
    : [];
  const localEditionSlot = edition
    ? resolveLocalEditionSlot(edition.generated_at, edition.edition_slot)
    : editionSlotForDate(new Date());
  const hasNonZeroEditionMetrics =
    editionMetrics.active_goals > 0 ||
    editionMetrics.locked_contracts > 0 ||
    editionMetrics.verified_checkpoints > 0 ||
    editionMetrics.fresh_ideas > 0 ||
    editionMetrics.completed_work_items > 0 ||
    editionMetrics.active_proactive_rules > 0;
  const hasEditionNarration =
    typeof edition?.summary_narration === "string" &&
    edition.summary_narration.trim().length > 0;
  const isEditionEmpty =
    Boolean(edition) &&
    momentsList.length === 0 &&
    focusPriorities.length === 0 &&
    !hasNonZeroEditionMetrics &&
    !hasEditionNarration;
  const showEmptyQuietEdition =
    isEditionEmpty && category === "all" && !includeHidden;

  return (
    <main
      aria-label={t(m.momentsTitle)}
      className={cn(
        "workspace-scrollbar flex min-h-0 flex-1 flex-col",
        "overflow-x-hidden overflow-y-auto bg-app-canvas",
      )}
    >
      <div
        className={cn(
          "mx-auto flex w-full min-w-0 max-w-6xl flex-col gap-6",
          "px-4 py-6 sm:px-8 sm:py-8",
        )}
        data-pulse-shell="moments"
      >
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
                      isViewingToday ? edition.generated_at : undefined,
                      edition.reference_day ?? "",
                      locale,
                    )}
                  </span>
                </>
              ) : null}
              {edition && (edition.new_count ?? 0) > 0 ? (
                <StatusPill tone="info">
                  {t(m.editionNewCount, { count: edition.new_count ?? 0 })}
                </StatusPill>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <div className="inline-flex items-center rounded-lg border border-border bg-card p-0.5">
                <button
                  aria-label={t(m.editionPreviousDay)}
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => {
                    markSeenSeqRef.current += 1;
                    refreshSeqRef.current += 1;
                    markReadInFlightRef.current = false;
                    refreshInFlightRef.current = false;
                    setMarkSeenError(null);
                    setRefreshError(null);
                    setSelectedDay((current) => shiftDayKey(current, -1));
                  }}
                  type="button"
                >
                  <Icon icon={ArrowLeft01Icon} size={13} />
                </button>
                {!isViewingToday ? (
                  <button
                    className="rounded-md px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => {
                      markSeenSeqRef.current += 1;
                      refreshSeqRef.current += 1;
                      markReadInFlightRef.current = false;
                      refreshInFlightRef.current = false;
                      setMarkSeenError(null);
                      setRefreshError(null);
                      setSelectedDay(todayStr);
                    }}
                    type="button"
                  >
                    {t(m.editionToday)}
                  </button>
                ) : null}
                <button
                  aria-label={t(m.editionNextDay)}
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                  disabled={isViewingToday}
                  onClick={() => {
                    markSeenSeqRef.current += 1;
                    refreshSeqRef.current += 1;
                    markReadInFlightRef.current = false;
                    refreshInFlightRef.current = false;
                    setMarkSeenError(null);
                    setRefreshError(null);
                    setSelectedDay((current) => {
                      const next = shiftDayKey(current, 1);
                      return next > todayStr ? todayStr : next;
                    });
                  }}
                  type="button"
                >
                  <Icon icon={ArrowRight01Icon} size={13} />
                </button>
              </div>

              {edition && (edition.new_count ?? 0) > 0 && isViewingToday ? (
                <Button
                  className="rounded-lg"
                  loading={markMomentsSeen.isPending}
                  onClick={() => void handleMarkEditionRead()}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {markMomentsSeen.isPending ? null : (
                    <Icon icon={Tick02Icon} size={13} />
                  )}
                  {t(m.markEditionRead)}
                </Button>
              ) : null}

              <Button
                className="rounded-lg"
                loading={editionQuery.isFetching || refreshMoments.isPending}
                onClick={() => void handleRefreshEdition()}
                size="compact"
                tone="secondary"
                type="button"
              >
                {editionQuery.isFetching || refreshMoments.isPending ? null : (
                  <Icon icon={RefreshIcon} size={13} />
                )}
                {t(m.refresh)}
              </Button>
            </div>
          </div>

          {refreshError ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-2.5 text-xs text-destructive"
              role="alert"
            >
              <p className="inline-flex min-w-0 items-center gap-1.5 [overflow-wrap:anywhere]">
                <Icon className="shrink-0" icon={AlertCircleIcon} size={14} />
                {refreshError}
              </p>
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  className="rounded-lg"
                  loading={refreshMoments.isPending}
                  onClick={() => void handleRefreshEdition()}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(m.retry)}
                </Button>
                <Button
                  aria-label={t(m.close)}
                  className="size-6 rounded-md p-0 text-current"
                  data-voice-close
                  onClick={() => setRefreshError(null)}
                  size="compact"
                  tone="ghost"
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={13} />
                </Button>
              </div>
            </div>
          ) : null}

          {markSeenError ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-2.5 text-xs text-destructive"
              role="alert"
            >
              <p className="inline-flex min-w-0 items-center gap-1.5 [overflow-wrap:anywhere]">
                <Icon className="shrink-0" icon={AlertCircleIcon} size={14} />
                {markSeenError}
              </p>
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  className="rounded-lg"
                  loading={markMomentsSeen.isPending}
                  onClick={() => void handleMarkEditionRead()}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(m.retry)}
                </Button>
                <Button
                  aria-label={t(m.close)}
                  className="size-6 rounded-md p-0 text-current"
                  data-voice-close
                  onClick={() => setMarkSeenError(null)}
                  size="compact"
                  tone="ghost"
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={13} />
                </Button>
              </div>
            </div>
          ) : null}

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
                    ? localizeEditionHeadline(edition, language, t)
                    : t(m.momentsTitle)}
                </h1>
              )}
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                {t(m.momentsSubtitle)}
              </p>
              {editionHighlights.length > 0 ? (
                <div className="mt-3 rounded-xl border border-border/80 bg-card/80 px-4 py-3">
                  <p className="text-[11px] font-medium text-muted-foreground">
                    {t(m.momentsHighlightsLabel)}
                  </p>
                  <ul className="mt-1.5 flex flex-col gap-1 text-xs leading-relaxed text-foreground">
                    {editionHighlights.map((highlight, idx) => (
                      <li
                        className="flex items-start gap-2 [overflow-wrap:anywhere]"
                        key={`${idx}-${highlight}`}
                      >
                        <span
                          aria-hidden="true"
                          className="mt-1.5 size-1.5 shrink-0 rounded-full bg-lake-500"
                        />
                        <span>{highlight}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>

            {edition && !showEmptyQuietEdition ? (
              <EditionAudioStrip
                narration={localizeEditionNarration(
                  edition,
                  localEditionSlot,
                  pendingNeedsYouCount,
                  language,
                  t,
                )}
                tenantId={tenantId}
              />
            ) : null}

            {/* Architectural Stationery Telemetry Ledger */}
            {edition && !showEmptyQuietEdition ? (
              <dl className="grid grid-cols-2 divide-y divide-border/70 border-y border-border sm:grid-cols-3 sm:divide-x sm:divide-y-0 lg:grid-cols-6">
                <LedgerMetric
                  label={t(m.metricActiveGoals)}
                  value={editionMetrics.active_goals}
                />
                <LedgerMetric
                  label={t(m.metricLockedContracts)}
                  value={editionMetrics.locked_contracts}
                />
                <LedgerMetric
                  label={t(m.metricVerifiedProofs)}
                  value={editionMetrics.verified_checkpoints}
                />
                <LedgerMetric
                  label={t(m.metricFreshIdeas)}
                  value={editionMetrics.fresh_ideas}
                />
                <LedgerMetric
                  label={t(m.metricCompletedWork)}
                  value={editionMetrics.completed_work_items}
                />
                <LedgerMetric
                  label={t(m.metricDreamingRules)}
                  value={editionMetrics.active_proactive_rules}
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
            <div className="flex min-w-0 flex-wrap items-center gap-3">
              <StatusPill tone="warning">
                {t(m.needsYouSpotlightTitle)}
              </StatusPill>
              <p className="text-sm text-foreground [overflow-wrap:anywhere]">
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
        {!showEmptyQuietEdition ? (
          <section
            aria-label={t(m.focusEyebrow)}
            className="flex flex-col gap-3"
          >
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
            ) : edition && focusPriorities.length > 0 ? (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                {focusPriorities.map((item, idx) => (
                  <Link
                    className="group relative flex min-w-0 flex-col justify-between gap-3 overflow-hidden rounded-xl border border-border bg-card p-4 transition-colors hover:border-border-hover hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    key={`${item.kind}-${item.rank}`}
                    to={
                      canOpenRoutePath(item.route_path) && item.route_path
                        ? item.route_path
                        : `/t/${encodeURIComponent(tenantId)}/goals`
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
                    <div className="min-w-0 pl-1">
                      <h3 className="text-[15px] font-medium leading-snug text-foreground group-hover:underline [overflow-wrap:anywhere]">
                        {item.title}
                      </h3>
                      <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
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
        ) : null}

        {/* Two-column Editorial Stream & Dreaming Margin */}
        <div className="grid min-w-0 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_310px]">
          <section className="flex min-w-0 flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="text-sm font-medium text-foreground">
                  {t(m.streamTitle)}
                </h2>
                {edition && (edition.hidden_count ?? 0) > 0 ? (
                  <button
                    className="rounded-md border border-border bg-card px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:border-border-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => setIncludeHidden((v) => !v)}
                    type="button"
                  >
                    {t(
                      includeHidden ? m.hideHiddenMoments : m.showHiddenMoments,
                      { count: edition.hidden_count ?? 0 },
                    )}
                  </button>
                ) : null}
              </div>
              <SegmentedTabs
                className="max-w-full flex-wrap"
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
            ) : edition && momentsList.length > 0 ? (
              <ol className="flex min-w-0 flex-col gap-3">
                {momentsList.map((item) => {
                  const proofOpen = expandedProofKeys.has(item.key);
                  const notice = feedbackNotices[item.key];
                  const isFeedbackPending = pendingFeedbackKeys.has(item.key);
                  return (
                    <li
                      className="min-w-0 overflow-hidden rounded-xl border border-border bg-card p-4 transition-colors hover:border-border-hover"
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
                          {item.is_new ? (
                            <span className="rounded bg-lake-500/12 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                              {t(m.editionNewBadge)}
                            </span>
                          ) : null}
                          {item.kind === "checkpoint_ready" ? (
                            <StatusPill tone="warning">
                              {t(m.momentReadyToVerifyBadge)}
                            </StatusPill>
                          ) : null}
                          {item.kind === "work_failed" ? (
                            <StatusPill tone="danger">
                              {t(m.momentFailedBadge)}
                            </StatusPill>
                          ) : null}
                          {item.muted ? (
                            <StatusPill tone="neutral">
                              {t(m.momentMutedBadge)}
                            </StatusPill>
                          ) : item.snoozed_until ? (
                            <StatusPill tone="neutral">
                              {t(m.momentSnoozedBadge)}
                            </StatusPill>
                          ) : null}
                          <span className="text-xs text-muted-foreground">
                            {formatMomentTime(item.timestamp ?? "", locale)}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          {item.goal_id &&
                          item.kind !== "goal_checkpoint" &&
                          item.kind !== "goal_drift" &&
                          item.kind !== "checkpoint_ready" ? (
                            <Link
                              className="inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted/80"
                              to={`/t/${encodeURIComponent(tenantId)}/goals?goal=${encodeURIComponent(item.goal_id)}`}
                            >
                              <Icon icon={Flag01Icon} size={11} />
                              {t(m.navGoals)}
                            </Link>
                          ) : null}
                          {canOpenRoutePath(item.route_path) &&
                          item.route_path ? (
                            <Link
                              className="inline-flex items-center gap-1 rounded text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              to={item.route_path}
                            >
                              {t(m.open)}
                              <Icon icon={ArrowRight01Icon} size={12} />
                            </Link>
                          ) : null}
                        </div>
                      </div>

                      <h3 className="mt-2.5 text-[15px] font-medium leading-snug text-foreground [overflow-wrap:anywhere]">
                        {item.title}
                      </h3>
                      <p className="mt-1 text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                        {item.summary}
                      </p>

                      {/* Proof-of-Work Evidence Strip */}
                      {item.proof ? (
                        <div className="mt-3 min-w-0 rounded-lg border border-border/80 bg-muted/45 px-3 py-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                              <Icon
                                className="shrink-0 text-foreground/75"
                                icon={ShieldCheckIcon}
                                size={14}
                              />
                              <span className="font-medium text-foreground [overflow-wrap:anywhere]">
                                {localizeProofLabel(item.proof.label, t)}
                              </span>
                            </div>
                            {item.proof.detail || item.proof.digest ? (
                              <button
                                aria-expanded={proofOpen}
                                className="inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
                          {proofOpen &&
                          (item.proof.detail || item.proof.digest) ? (
                            <div className="mt-2 space-y-1.5 border-t border-border/70 pt-2 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                              {item.proof.detail ? (
                                <p>{item.proof.detail}</p>
                              ) : null}
                              {item.proof.digest ? (
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-[11px] text-muted-foreground">
                                    {t(m.proofDigestLabel)}
                                  </span>
                                  <span className="max-w-full rounded bg-card px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                                    {item.proof.digest}
                                  </span>
                                </div>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      ) : null}

                      {/* Compact Preference Tuning Bar: primary Done/Restore pill + overflow menu for tuning */}
                      <div className="mt-3.5 flex flex-col gap-2 border-t border-border/70 pt-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <FeedbackPill
                              active={item.feedback_action === "acknowledge"}
                              disabled={isFeedbackPending}
                              icon={Tick02Icon}
                              label={
                                item.muted || item.snoozed_until
                                  ? t(m.momentRestoreButton)
                                  : t(m.feedbackAcknowledge)
                              }
                              onClick={() =>
                                void handleFeedback(item, "acknowledge")
                              }
                            />
                            <MomentFeedbackMenu
                              disabled={isFeedbackPending}
                              item={item}
                              onSelect={(action) =>
                                void handleFeedback(item, action)
                              }
                            />
                          </div>
                          {notice ? (
                            <div className="flex flex-wrap items-center gap-2">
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
                              {notice.canPromoteRule &&
                              promotingRuleKey !== item.key ? (
                                <button
                                  className="rounded px-1.5 py-0.5 text-[11px] font-medium text-foreground underline underline-offset-2 hover:bg-muted"
                                  onClick={() => {
                                    setPromotingRuleKey(item.key);
                                    const localizedAction =
                                      notice.action === "tell_sooner"
                                        ? t(m.feedbackTellSooner)
                                        : notice.action === "stay_silent"
                                          ? t(m.feedbackSilent)
                                          : t(m.feedbackLater);
                                    const localizedSource = localizeSourceLabel(
                                      item.source_label,
                                      t,
                                    ).trim();
                                    setPromoteRuleDraft(
                                      localizedSource
                                        ? `${localizedSource} → ${localizedAction}`
                                        : localizedAction,
                                    );
                                  }}
                                  type="button"
                                >
                                  {t(m.feedbackPromoteRule)}
                                </button>
                              ) : null}
                            </div>
                          ) : null}
                        </div>

                        {promotingRuleKey === item.key && notice?.action ? (
                          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 p-2">
                            <input
                              className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-app-placeholder focus:outline-none"
                              maxLength={190}
                              onChange={(e) =>
                                setPromoteRuleDraft(e.target.value)
                              }
                              placeholder={t(m.feedbackPromoteRulePlaceholder)}
                              type="text"
                              value={promoteRuleDraft}
                            />
                            <Button
                              className="rounded-lg"
                              disabled={isFeedbackPending}
                              onClick={() => setPromotingRuleKey(null)}
                              size="compact"
                              tone="secondary"
                              type="button"
                            >
                              {t(m.cancel)}
                            </Button>
                            <Button
                              className="rounded-lg"
                              disabled={!promoteRuleDraft.trim()}
                              loading={isFeedbackPending}
                              onClick={() =>
                                void handleFeedback(item, notice.action!, {
                                  promoteToRule: true,
                                  ruleText: promoteRuleDraft.trim(),
                                })
                              }
                              size="compact"
                              tone="primary"
                              type="button"
                            >
                              {t(m.feedbackPromoteRuleConfirm)}
                            </Button>
                          </div>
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
                {showEmptyQuietEdition ||
                focusPriorities.length > 0 ||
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
                        tone:
                          showEmptyQuietEdition && pendingNeedsYouCount === 0
                            ? "primary"
                            : "secondary",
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
          <aside className="flex min-w-0 flex-col gap-4">
            <section className="min-w-0 rounded-xl border border-border bg-card p-4">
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

              {edition && dreamingRules.length > 0 ? (
                <ul className="mt-3.5 flex flex-col divide-y divide-border/70">
                  {dreamingRules.map((rule) => (
                    <li className="py-2.5 first:pt-0 last:pb-0" key={rule.id}>
                      <p className="text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]">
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

              {edition && (edition.clues_count ?? 0) > 0 ? (
                <p className="mt-3 rounded-lg bg-muted/50 px-2.5 py-2 text-[11px] text-muted-foreground">
                  {t(m.dreamingCluesQueued, {
                    count: edition.clues_count ?? 0,
                  })}
                </p>
              ) : null}

              <div className="mt-3 border-t border-border/70 pt-3">
                <Link
                  className="inline-flex items-center gap-1 rounded text-xs font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  to={`/t/${encodeURIComponent(tenantId)}/settings/my-rules`}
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
                {lifeAlchemyEnabled ? (
                  <MarginLink
                    icon={Ticket02Icon}
                    label={t(m.flywheelLinkAlchemy)}
                    to={`/t/${encodeURIComponent(tenantId)}/library/life-alchemy`}
                  />
                ) : null}
                {liveStudioEnabled ? (
                  <MarginLink
                    icon={Building02Icon}
                    label={t(m.flywheelLinkStudio)}
                    to={`/t/${encodeURIComponent(tenantId)}/studio`}
                  />
                ) : null}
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
    <div className="flex min-w-0 flex-col gap-1.5 px-4 py-3 first:pl-0">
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

function MomentFeedbackMenu({
  disabled,
  item,
  onSelect,
}: {
  readonly disabled: boolean;
  readonly item: PersonalMomentItem;
  readonly onSelect: (action: PersonalMomentFeedbackAction) => void;
}) {
  const { t } = useTranslation();
  const items: ActionMenuItem[] = [
    {
      disabled,
      icon: <Icon icon={BellIcon} size={13} />,
      id: `${item.key}:tell_sooner`,
      label: t(m.feedbackTellSooner),
      onSelect: () => onSelect("tell_sooner"),
    },
    {
      disabled,
      icon: <Icon icon={Clock01Icon} size={13} />,
      id: `${item.key}:follow_up_later`,
      label: t(m.feedbackLater),
      onSelect: () => onSelect("follow_up_later"),
    },
    {
      disabled,
      icon: <Icon icon={BellOffIcon} size={13} />,
      id: `${item.key}:stay_silent`,
      label: t(m.feedbackSilent),
      onSelect: () => onSelect("stay_silent"),
    },
    {
      disabled,
      icon: <Icon icon={Note01Icon} size={13} />,
      id: `${item.key}:keep_note`,
      label: t(m.feedbackKeepNote),
      onSelect: () => onSelect("keep_note"),
    },
  ];
  return (
    <ActionMenu
      buttonClassName="inline-flex size-7 items-center justify-center rounded-md border border-border bg-muted/50 text-muted-foreground transition-colors hover:border-border-hover hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
      items={items}
      label={t(m.dreamingSidebarTitle)}
      placement="bottom-start"
      trigger={<Icon icon={MoreHorizontalIcon} size={14} />}
    />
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
