import {
  AlertCircleIcon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Flag01Icon,
  Idea01Icon,
  RefreshIcon,
  Sun03Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import { useExperimentalFeaturesControl } from "@/features/labs/use-labs";
import { dispatchOpenActionCenter } from "@/features/rooms/action-center/action-center-events";
import {
  needsYouInboxCount,
  normalizeNeedsYouInbox,
  useNeedsYouInbox,
} from "@/features/rooms/action-center/use-needs-you-inbox";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { dayKey } from "@/lib/date-format";

import { EditionAudioStrip } from "./edition-audio-strip";
import {
  editionSlotForDate,
  formatEditorialDate,
  resolveLocalEditionSlot,
} from "./moments-time";
import { personalPulseMessages as m } from "./personal-pulse.messages";
import { PersonalPulseNav } from "./personal-pulse-nav";
import {
  useMarkMomentsSeen,
  useMomentsEdition,
  usePersonalPulseCuration,
  useRecordMomentFeedback,
  useRefreshMomentsEdition,
  useSendToAnotherMe,
  useUpdatePersonalPulseCuration,
  type MomentsCategoryFilter,
  type PersonalMomentFeedbackAction,
  type PersonalMomentItem,
  type PersonalMomentsEditionSlot,
} from "./queries";
import {
  CurationBar,
  MomentCardV2,
  MomentsGeneratingBanner,
  MomentsOverflowSection,
  type MomentFeedbackNoticeV2,
} from "./v2-lingerx/moments-v2-components";
import { personalPulseV2Messages as v2m } from "./v2-lingerx/personal-pulse-v2.messages";
import {
  extractMomentFeedbackScope,
  isFallbackEdition,
  safeMoments,
  safeOverflowMoments,
  safeStringList,
} from "./v2-lingerx/personal-pulse-v2-model";

function shiftDayKey(rawDay: string, deltaDays: number): string {
  const parts = rawDay.split("-").map(Number);
  const year = parts[0] ?? new Date().getFullYear();
  const month = (parts[1] ?? 1) - 1;
  const day = parts[2] ?? 1;
  const d = new Date(year, month, day + deltaDays);
  return dayKey(d);
}

function editionBriefLabel(slot: PersonalMomentsEditionSlot | undefined) {
  switch (slot) {
    case "morning":
      return v2m.editionMorningBrief;
    case "midday":
      return v2m.editionMiddayBrief;
    case "evening":
      return v2m.editionEveningBrief;
    case "late":
      return v2m.editionLateBrief;
    default:
      return v2m.editionMorningBrief;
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

export function MomentsPage() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  return <MomentsPageContent key={tenantId} tenantId={tenantId} />;
}

function MomentsPageContent({ tenantId }: { readonly tenantId: string }) {
  const { language, t } = useTranslation();
  const labs = useExperimentalFeaturesControl();
  const lifeAlchemyEnabled = labs.isEffectiveEnabled("life-alchemy");
  const interfaceMode = useInterfaceMode();
  const expertMode = !(interfaceMode?.simple ?? true);
  const locale = formatLocale(language);

  const activeScopeRef = useRef(tenantId);
  const scopeSeqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const markSeenSeqRef = useRef(0);
  const refreshInFlightRef = useRef(false);
  const markReadInFlightRef = useRef(false);
  const feedbackInFlightKeysRef = useRef<Set<string>>(new Set());
  const delegateInFlightKeysRef = useRef<Set<string>>(new Set());
  const wasGeneratingRef = useRef(false);

  useEffect(() => {
    const feedbackInFlightKeys = feedbackInFlightKeysRef.current;
    const delegateInFlightKeys = delegateInFlightKeysRef.current;
    activeScopeRef.current = tenantId;
    scopeSeqRef.current += 1;
    refreshInFlightRef.current = false;
    markReadInFlightRef.current = false;
    feedbackInFlightKeys.clear();
    delegateInFlightKeys.clear();
    wasGeneratingRef.current = false;
    return () => {
      activeScopeRef.current = "";
      scopeSeqRef.current += 1;
      refreshInFlightRef.current = false;
      markReadInFlightRef.current = false;
      feedbackInFlightKeys.clear();
      delegateInFlightKeys.clear();
    };
  }, [tenantId]);

  const todayStr = dayKey(new Date());
  const [selectedDay, setSelectedDay] = useState<string>(todayStr);
  const [includeHidden, setIncludeHidden] = useState(false);
  const [category, setCategory] = useState<MomentsCategoryFilter>("all");
  const [pollGeneration, setPollGeneration] = useState(0);
  const [expandedSourceKeys, setExpandedSourceKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [overflowExpanded, setOverflowExpanded] = useState(false);
  const [feedbackNotices, setFeedbackNotices] = useState<
    ReadonlyMap<string, MomentFeedbackNoticeV2>
  >(() => new Map());
  const [promotingRuleKey, setPromotingRuleKey] = useState<string | null>(null);
  const [promoteRuleDraft, setPromoteRuleDraft] = useState("");
  const [pendingFeedbackKeys, setPendingFeedbackKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [delegatingKeys, setDelegatingKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [delegateBanner, setDelegateBanner] = useState<{
    readonly isError?: boolean;
    readonly roomId?: string;
    readonly text: string;
  } | null>(null);
  const [markSeenError, setMarkSeenError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const isViewingToday = selectedDay >= todayStr;
  const editionQuery = useMomentsEdition(
    tenantId,
    category,
    selectedDay,
    includeHidden,
    { pollGeneration },
  );
  const curationQuery = usePersonalPulseCuration(tenantId);
  const updateCuration = useUpdatePersonalPulseCuration(tenantId);
  const refreshMoments = useRefreshMomentsEdition(tenantId);
  const markMomentsSeen = useMarkMomentsSeen(tenantId);
  const recordFeedback = useRecordMomentFeedback(tenantId);
  const sendToAnotherMe = useSendToAnotherMe(tenantId);
  const needsYou = useNeedsYouInbox(tenantId, Boolean(tenantId));
  const pendingNeedsYouCount = useMemo(
    () => needsYouInboxCount(normalizeNeedsYouInbox(needsYou.data)),
    [needsYou.data],
  );

  const edition = editionQuery.data;
  const isGenerating = Boolean(edition?.generating);

  useEffect(() => {
    if (wasGeneratingRef.current && !isGenerating && edition) {
      showToast({ message: t(v2m.updatedNotice), tone: "success" });
    }
    wasGeneratingRef.current = isGenerating;
  }, [edition, isGenerating, t]);

  const filterTabs: readonly SegmentedTab<MomentsCategoryFilter>[] = useMemo(
    () => [
      { id: "all", label: t(v2m.momentsFilterAll) },
      { id: "needs_you", label: t(v2m.momentsFilterNeedsYou) },
      { id: "goal_proof", label: t(v2m.momentsFilterGoals) },
      { id: "agent_work", label: t(v2m.momentsFilterAssistant) },
      { id: "reflections", label: t(v2m.momentsFilterNotes) },
    ],
    [t],
  );

  function toggleSources(key: string) {
    setExpandedSourceKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  async function handleSaveCuration(
    payload: Parameters<typeof updateCuration.mutateAsync>[0],
  ): Promise<boolean> {
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    try {
      await updateCuration.mutateAsync(payload);
      if (
        activeScopeRef.current !== reqScope ||
        scopeSeqRef.current !== scopeSeq
      ) {
        return false;
      }
      showToast({ message: t(v2m.curationSavedNotice), tone: "success" });
      return true;
    } catch {
      return false;
    }
  }

  async function handleDelegatePrompt(
    item: PersonalMomentItem,
    prompt: string,
  ) {
    const momentKey = item.key;
    if (delegateInFlightKeysRef.current.has(momentKey)) return;
    delegateInFlightKeysRef.current.add(momentKey);
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    const isScopeStale = () =>
      activeScopeRef.current !== reqScope || scopeSeqRef.current !== scopeSeq;
    setFeedbackNotices((current) => {
      if (!current.has(momentKey)) return current;
      const next = new Map(current);
      next.delete(momentKey);
      return next;
    });
    setDelegatingKeys((current) => {
      const next = new Set(current);
      next.add(momentKey);
      return next;
    });
    try {
      const { roomId } = await sendToAnotherMe.mutateAsync(prompt);
      if (isScopeStale()) return;
      setDelegateBanner({ roomId, text: t(v2m.sentToAssistant) });
    } catch {
      if (isScopeStale()) return;
      const message = t(m.anotherMeUnavailable);
      setFeedbackNotices((current) => {
        const next = new Map(current);
        next.set(momentKey, { isError: true, text: message });
        return next;
      });
      showToast({ message, tone: "danger" });
    } finally {
      if (!isScopeStale()) {
        delegateInFlightKeysRef.current.delete(momentKey);
        setDelegatingKeys((current) => {
          const next = new Set(current);
          next.delete(momentKey);
          return next;
        });
      }
    }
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
    const scope = extractMomentFeedbackScope(item);
    try {
      const res = await recordFeedback.mutateAsync({
        action,
        entityAnchors: scope.entityAnchors,
        momentKey,
        momentKind: item.kind,
        promoteToRule: options?.promoteToRule,
        ruleText: options?.ruleText,
        subjectTitle: item.title,
        topicSignature: scope.topicSignature,
      });
      if (isScopeStale()) return;
      let confirmation = t(m.feedbackSavedAck);
      let canPromoteRule = false;
      if (res?.applied_rule_text) {
        confirmation = t(m.feedbackSavedRule, { rule: res.applied_rule_text });
      } else if (res?.saved_to_pocket_note) {
        confirmation = t(v2m.momentSavedPocketToast);
      } else if (action === "stay_silent") {
        confirmation = t(v2m.momentMutedCooldownToast);
        canPromoteRule = true;
      } else if (action === "follow_up_later") {
        confirmation = t(v2m.momentSnoozedToast);
        canPromoteRule = true;
      } else if (action === "tell_sooner") {
        confirmation = t(v2m.momentTellSoonerToast);
        canPromoteRule = true;
      }
      setFeedbackNotices((current) => {
        const next = new Map(current);
        next.set(momentKey, {
          action,
          canPromoteRule,
          isError: false,
          text: confirmation,
        });
        return next;
      });
      if (options?.promoteToRule) {
        setPromotingRuleKey(null);
        setPromoteRuleDraft("");
      }
    } catch {
      if (isScopeStale()) return;
      setFeedbackNotices((current) => {
        const next = new Map(current);
        next.set(momentKey, { isError: true, text: t(m.feedbackFailed) });
        return next;
      });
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
    setPollGeneration((current) => current + 1);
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

  const momentsList = useMemo(
    () => safeMoments(edition?.moments),
    [edition?.moments],
  );
  const overflowList = useMemo(
    () => safeOverflowMoments(edition?.overflow_moments),
    [edition?.overflow_moments],
  );
  const editionHighlights = useMemo(() => {
    if (
      !edition ||
      (edition.locale && !editionMatchesLanguage(edition.locale, language))
    ) {
      return [];
    }
    return safeStringList(edition.highlights).slice(0, 3);
  }, [edition, language]);

  const localEditionSlot = edition
    ? resolveLocalEditionSlot(edition.generated_at, edition.edition_slot)
    : editionSlotForDate(new Date());

  const serverHeadline =
    typeof edition?.headline === "string" &&
    edition.headline.trim().length > 0 &&
    (!edition.locale || editionMatchesLanguage(edition.locale, language))
      ? edition.headline.trim()
      : "";
  const serverNarration =
    typeof edition?.summary_narration === "string" &&
    edition.summary_narration.trim().length > 0 &&
    (!edition.locale || editionMatchesLanguage(edition.locale, language))
      ? edition.summary_narration.trim()
      : "";

  const isEditionEmpty =
    Boolean(edition) &&
    momentsList.length === 0 &&
    overflowList.length === 0 &&
    editionHighlights.length === 0 &&
    !serverNarration;
  const showEmptyQuietEdition =
    isEditionEmpty && category === "all" && !includeHidden;

  const displayHeadline =
    serverHeadline ||
    (showEmptyQuietEdition ? t(v2m.momentsQuietHeadline) : t(m.momentsTitle));

  const renderMomentCard = (item: PersonalMomentItem) => (
    <MomentCardV2
      collapseSourcesLabel={t(m.proofCollapse)}
      expertMode={expertMode}
      feedbackNotice={feedbackNotices.get(item.key)}
      isDelegating={delegatingKeys.has(item.key)}
      isFeedbackPending={pendingFeedbackKeys.has(item.key)}
      isLabEnabled={labs.isEffectiveEnabled}
      item={item}
      key={item.key}
      lifeAlchemyEnabled={lifeAlchemyEnabled}
      locale={locale}
      modelName={edition?.model_name}
      onDelegatePrompt={(target, prompt) =>
        void handleDelegatePrompt(target, prompt)
      }
      onFeedback={(target, action, opts) =>
        void handleFeedback(target, action, opts)
      }
      onPromoteRuleSubmit={(target, action, ruleText) =>
        void handleFeedback(target, action, {
          promoteToRule: true,
          ruleText,
        })
      }
      promoteRuleDraft={promoteRuleDraft}
      promotingRuleKey={promotingRuleKey}
      setPromoteRuleDraft={setPromoteRuleDraft}
      setPromotingRuleKey={setPromotingRuleKey}
      sourcesOpen={expandedSourceKeys.has(item.key)}
      tenantId={tenantId}
      toggleSources={toggleSources}
    />
  );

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
          "mx-auto flex w-full min-w-0 max-w-4xl flex-col gap-5",
          "px-4 py-6 sm:px-8 sm:py-8",
        )}
        data-pulse-shell="moments"
      >
        <PersonalPulseNav
          active="moments"
          generating={isGenerating}
          tenantId={tenantId}
        />

        {/* Editorial Masthead */}
        <header className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                <Icon
                  className="text-muted-foreground"
                  icon={Sun03Icon}
                  size={13}
                />
                {t(editionBriefLabel(localEditionSlot))}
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
                  data-voice-readonly=""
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
                    data-voice-readonly=""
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
                  data-voice-readonly=""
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
                  data-voice-risk="confirm"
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
                data-testid="moments-refresh-btn"
                data-voice-risk="confirm"
                loading={editionQuery.isFetching || refreshMoments.isPending}
                onClick={() => void handleRefreshEdition()}
                size="compact"
                tone="secondary"
                type="button"
              >
                {editionQuery.isFetching || refreshMoments.isPending ? null : (
                  <Icon icon={RefreshIcon} size={13} />
                )}
                {t(v2m.refreshBriefButton)}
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
                  data-voice-risk="confirm"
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
                  data-voice-close=""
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
                  data-voice-risk="confirm"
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
                  data-voice-close=""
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

          {/* Hero Brief */}
          <div className="flex flex-col gap-4">
            <div className="max-w-3xl">
              {editionQuery.isPending && !edition ? (
                <Skeleton className="h-8 w-3/4 rounded-lg" />
              ) : (
                <h1 className="font-slab text-2xl font-medium tracking-[-0.015em] text-foreground sm:text-[28px] sm:leading-[1.26] [overflow-wrap:anywhere]">
                  {displayHeadline}
                </h1>
              )}
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                {serverNarration || t(v2m.momentsSubtitle)}
              </p>

              {editionHighlights.length > 0 ? (
                <div className="mt-3.5 rounded-xl border border-border/80 bg-card px-4 py-3">
                  <p className="text-[11px] font-medium text-muted-foreground">
                    {t(v2m.momentsHighlightsTitle)}
                  </p>
                  <ul className="mt-1.5 flex flex-col gap-1.5 text-xs leading-relaxed text-foreground">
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

            {edition && !showEmptyQuietEdition && serverNarration ? (
              <EditionAudioStrip
                narration={serverNarration}
                tenantId={tenantId}
              />
            ) : null}

            {isGenerating ? (
              <MomentsGeneratingBanner
                isRefreshing={refreshMoments.isPending}
                onRetryRefresh={() => void handleRefreshEdition()}
                pollingTimedOut={editionQuery.pollingTimedOut}
              />
            ) : null}
          </div>
        </header>

        {/* One-line Natural Language Curation Bar */}
        <CurationBar
          curation={curationQuery.data}
          isSaving={updateCuration.isPending}
          onSave={handleSaveCuration}
          tenantId={tenantId}
        />

        {/* Delegate feedback banner */}
        {delegateBanner ? (
          <div
            className={cn(
              "flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-2.5 text-xs",
              delegateBanner.isError
                ? "border-destructive/30 bg-destructive/5 text-destructive"
                : "border-border bg-card text-foreground",
            )}
            role={delegateBanner.isError ? "alert" : "status"}
          >
            <span className="inline-flex min-w-0 items-center gap-1.5 [overflow-wrap:anywhere]">
              <Icon
                className="shrink-0"
                icon={
                  delegateBanner.isError
                    ? AlertCircleIcon
                    : CheckmarkCircle02Icon
                }
                size={14}
              />
              {delegateBanner.text}
            </span>
            <div className="flex items-center gap-2">
              {delegateBanner.roomId ? (
                <Link
                  className="inline-flex items-center gap-1 rounded font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(delegateBanner.roomId)}/chat`}
                >
                  {t(v2m.openAssistantChat)}
                  <Icon icon={ArrowRight01Icon} size={12} />
                </Link>
              ) : null}
              <button
                aria-label={t(m.close)}
                className="inline-flex size-6 items-center justify-center rounded-md text-current opacity-70 hover:opacity-100"
                data-voice-close=""
                onClick={() => setDelegateBanner(null)}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={13} />
              </button>
            </div>
          </div>
        ) : null}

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
              data-voice-readonly=""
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

        {/* Curated Moments Stream (<= 5 primary + collapsible overflow) */}
        <section className="flex min-w-0 flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-sm font-medium text-foreground">
                {t(v2m.momentsStreamTitle)}
              </h2>
              {edition && (edition.hidden_count ?? 0) > 0 ? (
                <button
                  className="rounded-md border border-border bg-card px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:border-border-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-voice-readonly=""
                  onClick={() => setIncludeHidden((v) => !v)}
                  type="button"
                >
                  {t(
                    includeHidden ? m.hideHiddenMoments : m.showHiddenMoments,
                    {
                      count: edition.hidden_count ?? 0,
                    },
                  )}
                </button>
              ) : null}
            </div>
            <SegmentedTabs
              className="max-w-full flex-wrap"
              items={filterTabs}
              label={t(v2m.momentsStreamTitle)}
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
          ) : momentsList.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-4">
              <ol className="flex min-w-0 flex-col gap-3">
                {momentsList.map(renderMomentCard)}
              </ol>

              <MomentsOverflowSection
                count={overflowList.length}
                expanded={overflowExpanded}
                onToggle={() => setOverflowExpanded((current) => !current)}
                renderItems={() => overflowList.map(renderMomentCard)}
              />
            </div>
          ) : (
            <div className="flex flex-col items-start gap-3 rounded-xl border border-border bg-app-surface-soft/50 p-6">
              <p className="text-sm font-medium text-foreground">
                {t(v2m.momentsEmptyTitle)}
              </p>
              <p className="max-w-lg text-sm leading-relaxed text-muted-foreground">
                {t(v2m.momentsEmptyBody)}
              </p>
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
                  {t(v2m.momentsEmptyGoIdeas)}
                </Link>
                <Link
                  className={buttonClassName({
                    className: "rounded-lg",
                    size: "compact",
                    tone: pendingNeedsYouCount === 0 ? "primary" : "secondary",
                  })}
                  to={`/t/${encodeURIComponent(tenantId)}/goals`}
                >
                  <Icon icon={Flag01Icon} size={13} />
                  {t(v2m.momentsEmptyGoGoals)}
                </Link>
              </div>
            </div>
          )}

          {edition && isFallbackEdition(edition) && !showEmptyQuietEdition ? (
            <p
              className="pt-1 text-center text-xs text-muted-foreground"
              data-testid="moments-fallback-note"
            >
              {t(v2m.momentsFallbackNote)}
            </p>
          ) : null}
        </section>
      </div>
    </main>
  );
}
