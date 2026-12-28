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
import { useEffect, useMemo, useReducer, useRef, useState } from "react";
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
  usePulseAuthEpoch,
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
  type PromotingRuleState,
} from "./v2-lingerx/moments-v2-components";
import { personalPulseV2Messages as v2m } from "./v2-lingerx/personal-pulse-v2.messages";
import {
  MOMENT_PRIMARY_MAX,
  extractMomentFeedbackScope,
  isFallbackEdition,
  safeMoments,
  safeOverflowMoments,
  safeScalarString,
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

function safeNonNegativeCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0;
}

function dayScopedMomentKey(day: string, key: string): string {
  return `${day}\0${key}`;
}

export function MomentsPage() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const authEpoch = usePulseAuthEpoch();
  return (
    <MomentsPageContent key={`${tenantId}\0${authEpoch}`} tenantId={tenantId} />
  );
}

interface MomentsDelegateBanner {
  readonly isError?: boolean;
  readonly roomId?: string;
  readonly text: string;
}

interface MomentsDayViewState {
  readonly delegateBanner: MomentsDelegateBanner | null;
  readonly markSeenError: string | null;
  readonly overflowExpanded: boolean;
  readonly promotingRule: PromotingRuleState | null;
  readonly refreshError: string | null;
  readonly selectedDay: string;
}

type MomentsDayViewAction =
  | { readonly day: string; readonly type: "switch_day" }
  | {
      readonly banner: MomentsDelegateBanner | null;
      readonly type: "set_delegate_banner";
    }
  | { readonly error: string | null; readonly type: "set_mark_seen_error" }
  | { readonly error: string | null; readonly type: "set_refresh_error" }
  | { readonly type: "toggle_overflow" }
  | {
      readonly rule: PromotingRuleState | null;
      readonly type: "set_promoting_rule";
    }
  | {
      readonly day: string;
      readonly draft: string;
      readonly key: string;
      readonly type: "update_promoting_draft";
    }
  | {
      readonly day: string;
      readonly key: string;
      readonly type: "clear_promoting_if_match";
    };

function createInitialDayViewState(today: string): MomentsDayViewState {
  return {
    delegateBanner: null,
    markSeenError: null,
    overflowExpanded: false,
    promotingRule: null,
    refreshError: null,
    selectedDay: today,
  };
}

function momentsDayViewReducer(
  state: MomentsDayViewState,
  action: MomentsDayViewAction,
): MomentsDayViewState {
  switch (action.type) {
    case "switch_day":
      return {
        delegateBanner: null,
        markSeenError: null,
        overflowExpanded: false,
        promotingRule: null,
        refreshError: null,
        selectedDay: action.day,
      };
    case "set_delegate_banner":
      return { ...state, delegateBanner: action.banner };
    case "set_mark_seen_error":
      return { ...state, markSeenError: action.error };
    case "set_refresh_error":
      return { ...state, refreshError: action.error };
    case "toggle_overflow":
      return { ...state, overflowExpanded: !state.overflowExpanded };
    case "set_promoting_rule":
      return { ...state, promotingRule: action.rule };
    case "update_promoting_draft":
      return state.promotingRule &&
        state.promotingRule.day === action.day &&
        state.promotingRule.key === action.key
        ? {
            ...state,
            promotingRule: { ...state.promotingRule, draft: action.draft },
          }
        : state;
    case "clear_promoting_if_match":
      return state.promotingRule &&
        state.promotingRule.day === action.day &&
        state.promotingRule.key === action.key
        ? { ...state, promotingRule: null }
        : state;
  }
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
  const [dayView, dispatchDayView] = useReducer(
    momentsDayViewReducer,
    todayStr,
    createInitialDayViewState,
  );
  const {
    delegateBanner,
    markSeenError,
    overflowExpanded,
    promotingRule,
    refreshError,
    selectedDay,
  } = dayView;
  const activeDayRef = useRef<string>(selectedDay);
  useEffect(() => {
    activeDayRef.current = selectedDay;
  }, [selectedDay]);
  const [includeHidden, setIncludeHidden] = useState(false);
  const [category, setCategory] = useState<MomentsCategoryFilter>("all");
  const [pollGeneration, setPollGeneration] = useState(0);
  const [expandedSourceKeys, setExpandedSourceKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [feedbackNotices, setFeedbackNotices] = useState<
    ReadonlyMap<string, MomentFeedbackNoticeV2>
  >(() => new Map());
  const [pendingFeedbackKeys, setPendingFeedbackKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [delegatingKeys, setDelegatingKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  function switchSelectedDay(nextDay: string) {
    markSeenSeqRef.current += 1;
    refreshSeqRef.current += 1;
    markReadInFlightRef.current = false;
    refreshInFlightRef.current = false;
    activeDayRef.current = nextDay;
    dispatchDayView({ day: nextDay, type: "switch_day" });
  }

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
    const reqDay = selectedDay;
    const scopedKey = dayScopedMomentKey(reqDay, item.key);
    if (delegateInFlightKeysRef.current.has(scopedKey)) return;
    delegateInFlightKeysRef.current.add(scopedKey);
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    const isScopeStale = () =>
      activeScopeRef.current !== reqScope ||
      scopeSeqRef.current !== scopeSeq ||
      activeDayRef.current !== reqDay;
    setFeedbackNotices((current) => {
      if (!current.has(scopedKey)) return current;
      const next = new Map(current);
      next.delete(scopedKey);
      return next;
    });
    setDelegatingKeys((current) => {
      const next = new Set(current);
      next.add(scopedKey);
      return next;
    });
    try {
      const { roomId } = await sendToAnotherMe.mutateAsync(prompt);
      if (isScopeStale()) return;
      dispatchDayView({
        banner: { roomId, text: t(v2m.sentToAssistant) },
        type: "set_delegate_banner",
      });
    } catch {
      if (isScopeStale()) return;
      const message = t(m.anotherMeUnavailable);
      setFeedbackNotices((current) => {
        const next = new Map(current);
        next.set(scopedKey, { isError: true, text: message });
        return next;
      });
      showToast({ message, tone: "danger" });
    } finally {
      if (
        activeScopeRef.current === reqScope &&
        scopeSeqRef.current === scopeSeq
      ) {
        delegateInFlightKeysRef.current.delete(scopedKey);
        setDelegatingKeys((current) => {
          if (!current.has(scopedKey)) return current;
          const next = new Set(current);
          next.delete(scopedKey);
          return next;
        });
      }
    }
  }

  async function handleFeedback(
    item: PersonalMomentItem,
    action: PersonalMomentFeedbackAction,
    options?: {
      editionDay?: string;
      promoteToRule?: boolean;
      ruleText?: string;
    },
  ) {
    const reqDay = options?.editionDay ?? selectedDay;
    if (options?.promoteToRule && reqDay !== activeDayRef.current) {
      return;
    }
    const momentKey = item.key;
    const scopedKey = dayScopedMomentKey(reqDay, momentKey);
    if (feedbackInFlightKeysRef.current.has(scopedKey)) return;
    feedbackInFlightKeysRef.current.add(scopedKey);
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    const isScopeStale = () =>
      activeScopeRef.current !== reqScope ||
      scopeSeqRef.current !== scopeSeq ||
      activeDayRef.current !== reqDay;
    setPendingFeedbackKeys((current) => {
      const next = new Set(current);
      next.add(scopedKey);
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
        subjectTitle: safeScalarString(item.title),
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
        next.set(scopedKey, {
          action,
          canPromoteRule,
          isError: false,
          text: confirmation,
        });
        return next;
      });
      if (options?.promoteToRule) {
        dispatchDayView({
          day: reqDay,
          key: momentKey,
          type: "clear_promoting_if_match",
        });
      }
    } catch {
      if (isScopeStale()) return;
      setFeedbackNotices((current) => {
        const next = new Map(current);
        next.set(scopedKey, { isError: true, text: t(m.feedbackFailed) });
        return next;
      });
    } finally {
      if (
        activeScopeRef.current === reqScope &&
        scopeSeqRef.current === scopeSeq
      ) {
        feedbackInFlightKeysRef.current.delete(scopedKey);
        setPendingFeedbackKeys((current) => {
          if (!current.has(scopedKey)) return current;
          const next = new Set(current);
          next.delete(scopedKey);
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
    dispatchDayView({ error: null, type: "set_mark_seen_error" });
    try {
      await markMomentsSeen.mutateAsync();
    } catch {
      if (isStale()) return;
      const message = t(m.feedbackFailed);
      dispatchDayView({ error: message, type: "set_mark_seen_error" });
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
    dispatchDayView({ error: null, type: "set_refresh_error" });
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
      dispatchDayView({ error: message, type: "set_refresh_error" });
      showToast({ message, tone: "danger" });
    } finally {
      if (!isStale()) {
        refreshInFlightRef.current = false;
      }
    }
  }

  const rawPrimaryMoments = useMemo(
    () => safeMoments(edition?.moments),
    [edition?.moments],
  );
  const momentsList = useMemo(
    () => rawPrimaryMoments.slice(0, MOMENT_PRIMARY_MAX),
    [rawPrimaryMoments],
  );
  const overflowList = useMemo(() => {
    const extraPrimary = rawPrimaryMoments.slice(MOMENT_PRIMARY_MAX);
    const rawOverflow = safeOverflowMoments(edition?.overflow_moments);
    if (extraPrimary.length === 0) return rawOverflow;
    const seen = new Set(momentsList.map((item) => item.key));
    const combined: PersonalMomentItem[] = [];
    for (const item of [...extraPrimary, ...rawOverflow]) {
      if (seen.has(item.key)) continue;
      seen.add(item.key);
      combined.push(item);
    }
    return combined;
  }, [edition?.overflow_moments, momentsList, rawPrimaryMoments]);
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
    ? resolveLocalEditionSlot(
        typeof edition.generated_at === "string"
          ? edition.generated_at
          : undefined,
        edition.edition_slot,
      )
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

  const renderMomentCard = (item: PersonalMomentItem) => {
    const scopedKey = dayScopedMomentKey(selectedDay, item.key);
    return (
      <MomentCardV2
        collapseSourcesLabel={t(m.proofCollapse)}
        editionDay={selectedDay}
        expertMode={expertMode}
        feedbackNotice={feedbackNotices.get(scopedKey)}
        isDelegating={delegatingKeys.has(scopedKey)}
        isFeedbackPending={pendingFeedbackKeys.has(scopedKey)}
        isLabEnabled={labs.isEffectiveEnabled}
        item={item}
        key={scopedKey}
        lifeAlchemyEnabled={lifeAlchemyEnabled}
        locale={locale}
        modelName={
          typeof edition?.model_name === "string"
            ? edition.model_name
            : undefined
        }
        onCancelPromoteRule={() =>
          dispatchDayView({ rule: null, type: "set_promoting_rule" })
        }
        onDelegatePrompt={(target, prompt) =>
          void handleDelegatePrompt(target, prompt)
        }
        onFeedback={(target, action, opts) =>
          void handleFeedback(target, action, {
            ...opts,
            editionDay: selectedDay,
          })
        }
        onPromoteRuleDraftChange={(draft) =>
          dispatchDayView({
            day: selectedDay,
            draft,
            key: item.key,
            type: "update_promoting_draft",
          })
        }
        onPromoteRuleSubmit={(target, action, ruleText, reqDay) =>
          void handleFeedback(target, action, {
            editionDay: reqDay,
            promoteToRule: true,
            ruleText,
          })
        }
        onStartPromoteRule={(target, draft) =>
          dispatchDayView({
            rule: { day: selectedDay, draft, key: target.key },
            type: "set_promoting_rule",
          })
        }
        promotingRule={promotingRule}
        sourcesOpen={expandedSourceKeys.has(scopedKey)}
        tenantId={tenantId}
        toggleSources={(key) =>
          toggleSources(dayScopedMomentKey(selectedDay, key))
        }
      />
    );
  };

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
                      isViewingToday && typeof edition.generated_at === "string"
                        ? edition.generated_at
                        : undefined,
                      safeScalarString(edition.reference_day),
                      locale,
                    )}
                  </span>
                </>
              ) : null}
              {edition && safeNonNegativeCount(edition.new_count) > 0 ? (
                <StatusPill tone="info">
                  {t(m.editionNewCount, {
                    count: safeNonNegativeCount(edition.new_count),
                  })}
                </StatusPill>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <div className="inline-flex items-center rounded-lg border border-border bg-card p-0.5">
                <button
                  aria-label={t(m.editionPreviousDay)}
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-voice-readonly=""
                  onClick={() =>
                    switchSelectedDay(shiftDayKey(selectedDay, -1))
                  }
                  type="button"
                >
                  <Icon icon={ArrowLeft01Icon} size={13} />
                </button>
                {!isViewingToday ? (
                  <button
                    className="rounded-md px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-voice-readonly=""
                    onClick={() => switchSelectedDay(todayStr)}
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
                    const next = shiftDayKey(selectedDay, 1);
                    switchSelectedDay(next > todayStr ? todayStr : next);
                  }}
                  type="button"
                >
                  <Icon icon={ArrowRight01Icon} size={13} />
                </button>
              </div>

              {edition &&
              safeNonNegativeCount(edition.new_count) > 0 &&
              isViewingToday ? (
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
                  onClick={() =>
                    dispatchDayView({ error: null, type: "set_refresh_error" })
                  }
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
                  onClick={() =>
                    dispatchDayView({
                      error: null,
                      type: "set_mark_seen_error",
                    })
                  }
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
          curationReady={
            curationQuery.isSuccess && curationQuery.data !== undefined
          }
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
                onClick={() =>
                  dispatchDayView({
                    banner: null,
                    type: "set_delegate_banner",
                  })
                }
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
              {edition && safeNonNegativeCount(edition.hidden_count) > 0 ? (
                <button
                  className="rounded-md border border-border bg-card px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:border-border-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-voice-readonly=""
                  onClick={() => setIncludeHidden((v) => !v)}
                  type="button"
                >
                  {t(
                    includeHidden ? m.hideHiddenMoments : m.showHiddenMoments,
                    {
                      count: safeNonNegativeCount(edition.hidden_count),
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
          ) : momentsList.length > 0 || overflowList.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-4">
              {momentsList.length > 0 ? (
                <ol className="flex min-w-0 flex-col gap-3">
                  {momentsList.map(renderMomentCard)}
                </ol>
              ) : null}

              <MomentsOverflowSection
                count={overflowList.length}
                expanded={overflowExpanded}
                onToggle={() => dispatchDayView({ type: "toggle_overflow" })}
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
