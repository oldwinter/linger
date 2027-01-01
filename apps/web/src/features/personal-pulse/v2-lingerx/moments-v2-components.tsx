import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
  BellIcon,
  BellOffIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Flag01Icon,
  MoreHorizontalIcon,
  Note01Icon,
  RefreshIcon,
  SentIcon,
  SlidersHorizontalIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
import type { ExperimentalFeatureId } from "@/features/labs/experimental-features";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import { useTranslation } from "@/i18n/use-translation";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";

import { formatMomentTime } from "../moments-time";
import { personalPulseMessages as m } from "../personal-pulse.messages";
import type {
  PersonalMomentFeedbackAction,
  PersonalMomentItem,
  PersonalPulseCuration,
  UpdatePersonalPulseCurationRequest,
} from "../queries";
import { personalPulseV2Messages as v2m } from "./personal-pulse-v2.messages";
import {
  CURATION_FOCUS_PROMPT_MAX_CODE_POINTS,
  type PromotableMomentFeedbackAction,
  clampMorningHour,
  countCodePoints,
  formatMorningHour,
  isPromotableMomentFeedbackAction,
  localizeHumanSourceMessage,
  normalizeCurationState,
  resolveBrowserTimeZone,
  resolveEvidenceRoutePath,
  resolveMomentPrimaryAction,
  safeEvidenceRefs,
  sanitizeModelLabel,
  safeScalarString,
  validateAndNormalizeCurationDraft,
} from "./personal-pulse-v2-model";

const MORNING_HOURS = Array.from({ length: 24 }, (_, hour) => hour);

export interface MomentFeedbackNoticeV2 {
  readonly action?: PersonalMomentFeedbackAction;
  readonly canPromoteRule?: boolean;
  readonly isError: boolean;
  readonly text: string;
}

export function MomentsGeneratingBanner({
  isRefreshing,
  onRetryRefresh,
  pollingTimedOut,
}: {
  readonly isRefreshing: boolean;
  readonly onRetryRefresh: () => void;
  readonly pollingTimedOut: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-app-surface-soft px-4 py-3 text-xs text-foreground"
      data-testid="moments-generating-banner"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <CalmStatusDot
          size="xs"
          tone={pollingTimedOut ? "attention" : "running"}
        />
        <p className="min-w-0 leading-relaxed [overflow-wrap:anywhere]">
          {t(
            pollingTimedOut
              ? v2m.momentsGeneratingTimedOut
              : v2m.momentsGeneratingBanner,
          )}
        </p>
      </div>
      {pollingTimedOut ? (
        <Button
          className="shrink-0 rounded-lg"
          data-voice-risk="confirm"
          loading={isRefreshing}
          onClick={onRetryRefresh}
          size="compact"
          tone="secondary"
          type="button"
        >
          {isRefreshing ? null : <Icon icon={RefreshIcon} size={12} />}
          {t(v2m.refreshBriefButton)}
        </Button>
      ) : null}
    </div>
  );
}

interface CurationEditorState {
  readonly autoNightly: boolean;
  readonly baseline: PersonalPulseCuration | null;
  readonly expanded: boolean;
  readonly focusPrompt: string;
  readonly localError: string | null;
  readonly morningHour: number;
  readonly mutedTopics: readonly string[];
  readonly savedNotice: boolean;
}

function CurationBarEditor({
  browserTz,
  isSaving,
  onCancel,
  onChange,
  onCompositionChange,
  onRemoveMutedTopic,
  onSubmit,
  state,
  tenantId,
}: {
  readonly browserTz: string;
  readonly isSaving: boolean;
  readonly onCancel: () => void;
  readonly onChange: (patch: Partial<CurationEditorState>) => void;
  readonly onCompositionChange: (composing: boolean) => void;
  readonly onRemoveMutedTopic: (topic: string) => void;
  readonly onSubmit: (event: FormEvent) => void;
  readonly state: CurationEditorState;
  readonly tenantId: string;
}) {
  const { t } = useTranslation();
  const focusCount = countCodePoints(state.focusPrompt.trim());

  return (
    <form
      className="flex flex-col gap-4 border-t border-border/70 bg-app-surface-soft/45 px-4 py-4"
      onSubmit={onSubmit}
    >
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label
            className="text-xs font-medium text-foreground"
            htmlFor="pulse-curation-focus-input"
          >
            {t(v2m.curationFocusLabel)}
          </label>
          <span className="text-[11px] tabular-nums text-muted-foreground">
            {t(v2m.curationFocusHint, {
              count: focusCount,
              max: CURATION_FOCUS_PROMPT_MAX_CODE_POINTS,
            })}
          </span>
        </div>
        <input
          className="ui-field-control w-full bg-card text-sm text-foreground placeholder:text-app-placeholder"
          data-testid="pulse-curation-focus-input"
          id="pulse-curation-focus-input"
          onChange={(event) => onChange({ focusPrompt: event.target.value })}
          onCompositionEnd={() => onCompositionChange(false)}
          onCompositionStart={() => onCompositionChange(true)}
          placeholder={t(v2m.curationFocusPlaceholder)}
          type="text"
          value={state.focusPrompt}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium text-foreground">
          {t(v2m.curationMutedTopicsLabel)}
        </span>
        {state.mutedTopics.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {state.mutedTopics.map((topic) => (
              <span
                className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1 text-xs text-foreground"
                key={topic}
              >
                <span className="min-w-0 truncate">{topic}</span>
                <button
                  aria-label={t(v2m.curationRestoreTopicAria, {
                    topic: compactAriaTarget(topic) || topic,
                  })}
                  className="inline-flex shrink-0 items-center gap-0.5 rounded-full px-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-voice-risk="confirm"
                  onClick={() => onRemoveMutedTopic(topic)}
                  type="button"
                >
                  <span>{t(v2m.curationRestoreTopicLabel)}</span>
                  <Icon icon={Cancel01Icon} size={11} />
                </button>
              </span>
            ))}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            {t(v2m.curationMutedTopicsEmpty)}
          </p>
        )}
      </div>

      <div className="flex flex-col gap-3 rounded-xl border border-border/80 bg-card p-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          <button
            aria-checked={state.autoNightly}
            aria-label={t(v2m.curationAutoNightlyLabel)}
            className={cn(
              "mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              state.autoNightly
                ? "border-foreground bg-foreground"
                : "border-border bg-muted",
            )}
            data-testid="pulse-curation-nightly-switch"
            data-voice-risk="confirm"
            onClick={() => onChange({ autoNightly: !state.autoNightly })}
            role="switch"
            type="button"
          >
            <span
              aria-hidden="true"
              className={cn(
                "block size-3.5 rounded-full bg-background transition-transform",
                state.autoNightly ? "translate-x-4" : "translate-x-0.5",
              )}
            />
          </button>
          <div className="min-w-0">
            <p className="text-xs font-medium text-foreground">
              {t(v2m.curationAutoNightlyLabel)}
            </p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
              {t(v2m.curationAutoNightlyHint)}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">
              {t(v2m.curationMorningHourLabel)}
            </span>
            <Select
              aria-label={t(v2m.curationMorningHourLabel)}
              className="w-24 !border-border bg-card text-xs tabular-nums"
              disabled={!state.autoNightly || isSaving}
              onValueChange={(value) =>
                onChange({ morningHour: clampMorningHour(Number(value)) })
              }
              value={String(state.morningHour)}
            >
              {MORNING_HOURS.map((hour) => (
                <SelectItem key={hour} value={String(hour)}>
                  {formatMorningHour(hour)}
                </SelectItem>
              ))}
            </Select>
          </div>
          <span className="text-[11px] text-muted-foreground">
            {t(v2m.curationTimezoneLabel, { timezone: browserTz })}
          </span>
        </div>
      </div>

      {state.localError ? (
        <p
          className="inline-flex items-center gap-1.5 text-xs text-app-danger"
          role="alert"
        >
          <Icon className="shrink-0" icon={AlertCircleIcon} size={13} />
          {state.localError}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <Link
          className="inline-flex items-center gap-1 rounded text-xs font-medium text-muted-foreground transition-colors hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          to={`/t/${encodeURIComponent(tenantId)}/settings/my-rules`}
        >
          {t(v2m.curationManageRulesLink)}
          <Icon icon={ArrowRight01Icon} size={12} />
        </Link>

        <div className="flex items-center gap-2">
          <Button
            className="rounded-lg"
            disabled={isSaving}
            onClick={onCancel}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.cancel)}
          </Button>
          <Button
            className="rounded-lg"
            data-testid="pulse-curation-save"
            data-voice-risk="confirm"
            loading={isSaving}
            size="compact"
            tone="primary"
            type="submit"
          >
            {t(v2m.curationSaveButton)}
          </Button>
        </div>
      </div>
    </form>
  );
}

function CurationErrorBanner({
  isRetrying,
  onRetryLoad,
  variant,
}: {
  readonly isRetrying: boolean;
  readonly onRetryLoad?: () => void;
  readonly variant: "inline" | "standalone";
}) {
  const { t } = useTranslation();
  return (
    <div
      className={
        variant === "inline"
          ? "flex flex-wrap items-center justify-between gap-2 border-t border-destructive/20 bg-destructive/5 px-4 py-2"
          : "flex flex-wrap items-center justify-between gap-2"
      }
    >
      <span
        className="inline-flex min-w-0 items-center gap-2 text-xs text-destructive [overflow-wrap:anywhere]"
        role="alert"
      >
        <Icon className="shrink-0" icon={AlertCircleIcon} size={14} />
        {t(v2m.curationLoadError)}
      </span>
      {onRetryLoad ? (
        <Button
          className="rounded-lg"
          data-testid="pulse-curation-retry"
          data-voice-risk="confirm"
          loading={isRetrying}
          onClick={onRetryLoad}
          size="compact"
          tone="secondary"
          type="button"
        >
          {t(v2m.curationRetryButton)}
        </Button>
      ) : null}
    </div>
  );
}

export function CurationBar({
  curation,
  curationError = false,
  curationReady,
  isRetrying = false,
  isSaving,
  onRetryLoad,
  onSave,
  tenantId,
}: {
  readonly curation: PersonalPulseCuration | undefined;
  readonly curationError?: boolean;
  readonly curationReady: boolean;
  readonly isRetrying?: boolean;
  readonly isSaving: boolean;
  readonly onRetryLoad?: () => void;
  readonly onSave: (
    payload: UpdatePersonalPulseCurationRequest,
  ) => Promise<boolean>;
  readonly tenantId: string;
}) {
  const { t } = useTranslation();
  const normalized = curationReady ? normalizeCurationState(curation) : null;
  const [editorState, setEditorState] = useState<CurationEditorState>(() => ({
    autoNightly: normalized?.auto_nightly_enabled ?? true,
    baseline:
      curationReady && curation ? normalizeCurationState(curation) : null,
    expanded: false,
    focusPrompt: normalized?.focus_prompt ?? "",
    localError: null,
    morningHour: normalized?.local_morning_hour ?? 7,
    mutedTopics: normalized?.muted_topics ?? [],
    savedNotice: false,
  }));
  const saveInFlightRef = useRef(false);
  const draftGenRef = useRef(0);
  const composingRef = useRef(false);
  const activeTenantRef = useRef(tenantId);

  const browserTz = resolveBrowserTimeZone();

  useEffect(() => {
    activeTenantRef.current = tenantId;
    saveInFlightRef.current = false;
    draftGenRef.current += 1;
    return () => {
      activeTenantRef.current = "";
      saveInFlightRef.current = false;
      draftGenRef.current += 1;
    };
  }, [tenantId]);

  function patchEditor(patch: Partial<CurationEditorState>) {
    setEditorState((current) => ({ ...current, ...patch }));
  }

  function editDraft(patch: Partial<CurationEditorState>) {
    draftGenRef.current += 1;
    setEditorState((current) => ({ ...current, ...patch }));
  }

  function toggleExpanded() {
    if (!curationReady || !normalized) return;
    draftGenRef.current += 1;
    if (editorState.expanded) {
      patchEditor({ expanded: false, localError: null });
      return;
    }
    setEditorState({
      autoNightly: normalized.auto_nightly_enabled,
      baseline: normalized,
      expanded: true,
      focusPrompt: normalized.focus_prompt,
      localError: null,
      morningHour: normalized.local_morning_hour,
      mutedTopics: normalized.muted_topics,
      savedNotice: false,
    });
  }

  function removeMutedTopic(topic: string) {
    draftGenRef.current += 1;
    setEditorState((current) => ({
      ...current,
      mutedTopics: current.mutedTopics.filter((item) => item !== topic),
    }));
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (
      !curationReady ||
      !normalized ||
      composingRef.current ||
      saveInFlightRef.current ||
      isSaving
    ) {
      return;
    }
    patchEditor({ localError: null, savedNotice: false });
    const baseline = editorState.baseline ?? normalized;
    const validation = validateAndNormalizeCurationDraft(
      {
        autoNightlyEnabled: editorState.autoNightly,
        focusPrompt: editorState.focusPrompt,
        localMorningHour: editorState.morningHour,
        mutedTopics: editorState.mutedTopics,
        timezone: browserTz,
      },
      baseline,
    );
    if (!validation.ok) {
      patchEditor({
        localError: t(v2m.curationFocusTooLong, {
          max: CURATION_FOCUS_PROMPT_MAX_CODE_POINTS,
        }),
      });
      return;
    }
    if (Object.keys(validation.payload).length === 0) {
      patchEditor({ expanded: false, localError: null });
      return;
    }
    saveInFlightRef.current = true;
    const reqTenant = tenantId;
    const submittedGen = draftGenRef.current;
    const committedBaseline: PersonalPulseCuration = {
      ...baseline,
      ...validation.payload,
    };
    try {
      const ok = await onSave(validation.payload);
      if (activeTenantRef.current !== reqTenant) return;
      if (ok) {
        if (draftGenRef.current === submittedGen) {
          patchEditor({
            baseline: committedBaseline,
            expanded: false,
            savedNotice: true,
          });
        } else {
          // User continued typing while save was in flight: keep newer edits open
          // and advance baseline to the committed server state.
          patchEditor({
            baseline: committedBaseline,
            localError: null,
            savedNotice: false,
          });
        }
      } else {
        patchEditor({ localError: t(v2m.curationSaveFailed) });
      }
    } finally {
      if (activeTenantRef.current === reqTenant) {
        saveInFlightRef.current = false;
      }
    }
  }

  const scheduleSummary = normalized
    ? normalized.auto_nightly_enabled
      ? t(v2m.curationAutoNightlyBadge, {
          time: formatMorningHour(normalized.local_morning_hour),
        })
      : t(v2m.curationManualBadge)
    : "";

  if (!curationReady && curationError) {
    return (
      <section
        aria-label={t(v2m.curationBarAriaLabel)}
        className="rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-2.5"
        data-testid="pulse-curation-bar"
      >
        <CurationErrorBanner
          isRetrying={isRetrying}
          onRetryLoad={onRetryLoad}
          variant="standalone"
        />
      </section>
    );
  }

  return (
    <section
      aria-label={t(v2m.curationBarAriaLabel)}
      className="rounded-xl border border-border bg-card"
      data-testid="pulse-curation-bar"
    >
      <div className="flex flex-col gap-2 px-4 py-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-x-3">
        <button
          aria-expanded={curationReady && editorState.expanded}
          className="flex w-full min-w-0 items-start gap-2 rounded-md text-left text-xs leading-relaxed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-70 sm:w-auto sm:flex-1 sm:items-center"
          data-voice-readonly=""
          disabled={!curationReady}
          onClick={toggleExpanded}
          type="button"
        >
          <Icon
            className="mt-0.5 shrink-0 text-muted-foreground sm:mt-0"
            icon={SlidersHorizontalIcon}
            size={14}
          />
          <span
            className={cn(
              "min-w-0 [overflow-wrap:anywhere] sm:truncate",
              normalized?.focus_prompt
                ? "font-medium text-foreground"
                : "text-muted-foreground",
            )}
          >
            {normalized
              ? normalized.focus_prompt || t(v2m.curationFocusPlaceholder)
              : t(v2m.curationLoadingPlaceholder)}
          </span>
        </button>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 sm:justify-end">
          {normalized ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-app-surface-soft px-2.5 py-0.5 text-[11px] text-muted-foreground">
              <CalmStatusDot
                size="xs"
                tone={normalized.auto_nightly_enabled ? "online" : "idle"}
              />
              {scheduleSummary}
            </span>
          ) : null}
          {editorState.savedNotice && !editorState.expanded ? (
            <span
              className="inline-flex items-center gap-1 text-[11px] text-muted-foreground"
              role="status"
            >
              <Icon icon={CheckmarkCircle02Icon} size={12} />
              {t(v2m.curationSavedNotice)}
            </span>
          ) : null}
          <Button
            aria-expanded={curationReady && editorState.expanded}
            className="rounded-lg"
            data-testid="pulse-curation-toggle"
            data-voice-readonly=""
            disabled={!curationReady}
            onClick={toggleExpanded}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(
              editorState.expanded
                ? v2m.curationFoldButton
                : v2m.curationEditButton,
            )}
            <Icon
              icon={editorState.expanded ? ArrowUp01Icon : ArrowDown01Icon}
              size={12}
            />
          </Button>
        </div>
      </div>

      {curationReady && curationError ? (
        <CurationErrorBanner
          isRetrying={isRetrying}
          onRetryLoad={onRetryLoad}
          variant="inline"
        />
      ) : null}

      {curationReady && editorState.expanded ? (
        <CurationBarEditor
          browserTz={browserTz}
          isSaving={isSaving}
          onCancel={() => {
            draftGenRef.current += 1;
            patchEditor({ expanded: false });
          }}
          onChange={editDraft}
          onCompositionChange={(composing) => {
            composingRef.current = composing;
          }}
          onRemoveMutedTopic={removeMutedTopic}
          onSubmit={(event) => void handleSubmit(event)}
          state={editorState}
          tenantId={tenantId}
        />
      ) : null}
    </section>
  );
}

function MomentSourcesPanel({
  collapseSourcesLabel,
  evidenceRefs,
  legacyDetail,
  lifeAlchemyEnabled,
  onToggle,
  sanitizedModel,
  sourcesOpen,
  tenantId,
}: {
  readonly collapseSourcesLabel: string;
  readonly evidenceRefs: ReturnType<typeof safeEvidenceRefs>;
  readonly legacyDetail: string;
  readonly lifeAlchemyEnabled: boolean;
  readonly onToggle: () => void;
  readonly sanitizedModel: string;
  readonly sourcesOpen: boolean;
  readonly tenantId: string;
}) {
  const { t } = useTranslation();
  return (
    <div className="mt-3 min-w-0 rounded-lg border border-border/70 bg-app-surface-soft/65 px-3 py-2">
      <button
        aria-expanded={sourcesOpen}
        className="flex w-full items-center justify-between gap-2 rounded text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-voice-readonly=""
        onClick={onToggle}
        type="button"
      >
        <span>
          {sourcesOpen
            ? collapseSourcesLabel
            : t(v2m.momentEvidenceToggle, {
                count: Math.max(evidenceRefs.length, 1),
              })}
        </span>
        <Icon
          className="shrink-0"
          icon={sourcesOpen ? ArrowUp01Icon : ArrowDown01Icon}
          size={12}
        />
      </button>

      {sourcesOpen ? (
        <div className="mt-2 flex min-w-0 flex-col gap-2 border-t border-border/60 pt-2 text-xs">
          {evidenceRefs.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {evidenceRefs.map((refItem) => {
                const href = resolveEvidenceRoutePath(
                  tenantId,
                  refItem,
                  lifeAlchemyEnabled,
                );
                const capsuleText = `${refItem.label}${refItem.date ? ` · ${refItem.date}` : ""}`;
                const stableKey = `${refItem.kind}:${refItem.ref ?? refItem.label}:${refItem.date ?? ""}`;
                return href ? (
                  <Link
                    className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/80 bg-card px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-border-hover hover:underline [overflow-wrap:anywhere]"
                    key={stableKey}
                    to={href}
                  >
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {capsuleText}
                    </span>
                    <Icon
                      className="shrink-0"
                      icon={ArrowRight01Icon}
                      size={10}
                    />
                  </Link>
                ) : (
                  <span
                    className="max-w-full rounded-md border border-border/70 bg-card px-2 py-0.5 text-[11px] text-muted-foreground [overflow-wrap:anywhere]"
                    key={stableKey}
                  >
                    {capsuleText}
                  </span>
                );
              })}
            </div>
          ) : null}

          {legacyDetail ? (
            <p className="leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
              {legacyDetail}
            </p>
          ) : null}

          {sanitizedModel ? (
            <p className="text-[11px] text-muted-foreground/80">
              {t(v2m.momentModelNote, { model: sanitizedModel })}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export interface PromotingRuleState {
  readonly action: PromotableMomentFeedbackAction;
  readonly day: string;
  readonly draft: string;
  readonly draftGen: number;
  readonly editionIdentity: string;
  readonly itemTitle: string;
  readonly key: string;
  readonly topicSignature: string;
}

function MomentFeedbackFooter({
  actionsDisabled,
  editionDay,
  editionIdentity,
  feedbackNotice,
  isFeedbackPending,
  item,
  onCancelPromoteRule,
  onFeedback,
  onPromoteRuleDraftChange,
  onPromoteRuleSubmit,
  onStartPromoteRule,
  promotingRule,
  sourceLabel,
}: {
  readonly actionsDisabled: boolean;
  readonly editionDay: string;
  readonly editionIdentity: string;
  readonly feedbackNotice?: MomentFeedbackNoticeV2;
  readonly isFeedbackPending: boolean;
  readonly item: PersonalMomentItem;
  readonly onCancelPromoteRule: () => void;
  readonly onFeedback: (
    item: PersonalMomentItem,
    action: PersonalMomentFeedbackAction,
  ) => void;
  readonly onPromoteRuleDraftChange: (value: string) => void;
  readonly onPromoteRuleSubmit: (
    item: PersonalMomentItem,
    action: PromotableMomentFeedbackAction,
    rule: PromotingRuleState,
  ) => void;
  readonly onStartPromoteRule: (
    item: PersonalMomentItem,
    action: PromotableMomentFeedbackAction,
    draft: string,
  ) => void;
  readonly promotingRule: PromotingRuleState | null;
  readonly sourceLabel: string;
}) {
  const { t } = useTranslation();
  if (!feedbackNotice) return null;
  const safeTitle = safeScalarString(item.title);
  const currentTopicSignature =
    typeof item.topic_signature === "string" ? item.topic_signature : "";
  const isPromotingThisItem =
    !actionsDisabled &&
    Boolean(feedbackNotice.canPromoteRule) &&
    promotingRule !== null &&
    isPromotableMomentFeedbackAction(feedbackNotice.action) &&
    promotingRule.action === feedbackNotice.action &&
    promotingRule.day === editionDay &&
    promotingRule.editionIdentity === editionIdentity &&
    promotingRule.key === item.key &&
    promotingRule.itemTitle === safeTitle &&
    promotingRule.topicSignature === currentTopicSignature;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <span
          className={cn(
            "inline-flex items-center gap-1 text-xs",
            feedbackNotice.isError
              ? "text-app-danger"
              : "text-muted-foreground",
          )}
          role={feedbackNotice.isError ? "alert" : "status"}
        >
          <Icon
            icon={
              feedbackNotice.isError ? AlertCircleIcon : CheckmarkCircle02Icon
            }
            size={13}
          />
          {feedbackNotice.text}
        </span>

        <div className="flex items-center gap-2">
          {feedbackNotice.action === "stay_silent" &&
          !feedbackNotice.isError ? (
            <button
              className="rounded px-1.5 py-0.5 text-[11px] font-medium text-foreground underline underline-offset-2 hover:bg-muted disabled:opacity-50"
              data-voice-risk="confirm"
              disabled={isFeedbackPending || actionsDisabled}
              onClick={() => onFeedback(item, "acknowledge")}
              type="button"
            >
              {t(v2m.momentUndoMute)}
            </button>
          ) : null}

          {feedbackNotice.canPromoteRule &&
          isPromotableMomentFeedbackAction(feedbackNotice.action) &&
          !isPromotingThisItem ? (
            <button
              className="rounded px-1.5 py-0.5 text-[11px] font-medium text-foreground underline underline-offset-2 hover:bg-muted disabled:opacity-50"
              data-voice-readonly=""
              disabled={actionsDisabled}
              onClick={() => {
                const originatingAction = feedbackNotice.action;
                if (!isPromotableMomentFeedbackAction(originatingAction)) {
                  return;
                }
                const actionText =
                  originatingAction === "tell_sooner"
                    ? t(v2m.momentActionTellSooner)
                    : originatingAction === "stay_silent"
                      ? t(v2m.momentLessLikeThis)
                      : t(v2m.momentActionSnooze8h);
                onStartPromoteRule(
                  item,
                  originatingAction,
                  sourceLabel ? `${sourceLabel} → ${actionText}` : actionText,
                );
              }}
              type="button"
            >
              {t(v2m.momentSaveAsRuleButton)}
            </button>
          ) : null}
        </div>
      </div>

      {isPromotingThisItem && promotingRule ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-app-surface-soft p-2">
          <input
            className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-app-placeholder focus:outline-none disabled:opacity-60"
            disabled={isFeedbackPending || actionsDisabled}
            maxLength={190}
            onChange={(event) => onPromoteRuleDraftChange(event.target.value)}
            placeholder={t(v2m.momentRulePlaceholder)}
            type="text"
            value={promotingRule.draft}
          />
          <Button
            className="rounded-lg"
            disabled={isFeedbackPending}
            onClick={onCancelPromoteRule}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.cancel)}
          </Button>
          <Button
            className="rounded-lg"
            data-voice-risk="confirm"
            disabled={
              isFeedbackPending ||
              !promotingRule.draft.trim() ||
              actionsDisabled
            }
            loading={isFeedbackPending}
            onClick={() =>
              onPromoteRuleSubmit(item, promotingRule.action, promotingRule)
            }
            size="compact"
            tone="primary"
            type="button"
          >
            {t(feedbackNotice.isError ? m.retry : v2m.momentRuleSaveButton)}
          </Button>
        </div>
      ) : null}
    </>
  );
}

interface MomentCardV2Props {
  readonly actionsDisabled?: boolean;
  readonly collapseSourcesLabel: string;
  readonly editionDay: string;
  readonly editionIdentity: string;
  readonly expertMode: boolean;
  readonly feedbackNotice?: MomentFeedbackNoticeV2;
  readonly isDelegating: boolean;
  readonly isFeedbackPending: boolean;
  readonly isLabEnabled: (id: ExperimentalFeatureId) => boolean;
  readonly item: PersonalMomentItem;
  readonly lifeAlchemyEnabled: boolean;
  readonly locale: string;
  readonly modelName?: string;
  readonly onCancelPromoteRule: () => void;
  readonly onDelegatePrompt: (item: PersonalMomentItem, prompt: string) => void;
  readonly onFeedback: (
    item: PersonalMomentItem,
    action: PersonalMomentFeedbackAction,
    options?: { promoteToRule?: boolean; ruleText?: string },
  ) => void;
  readonly onPromoteRuleDraftChange: (value: string) => void;
  readonly onPromoteRuleSubmit: (
    item: PersonalMomentItem,
    action: PromotableMomentFeedbackAction,
    rule: PromotingRuleState,
  ) => void;
  readonly onStartPromoteRule: (
    item: PersonalMomentItem,
    action: PromotableMomentFeedbackAction,
    draft: string,
  ) => void;
  readonly promotingRule: PromotingRuleState | null;
  readonly sourcesOpen: boolean;
  readonly tenantId: string;
  readonly toggleSources: (key: string) => void;
}

export function MomentCardV2({
  actionsDisabled = false,
  collapseSourcesLabel,
  editionDay,
  editionIdentity,
  expertMode,
  feedbackNotice,
  isDelegating,
  isFeedbackPending,
  isLabEnabled,
  item,
  lifeAlchemyEnabled,
  locale,
  modelName,
  onCancelPromoteRule,
  onDelegatePrompt,
  onFeedback,
  onPromoteRuleDraftChange,
  onPromoteRuleSubmit,
  onStartPromoteRule,
  promotingRule,
  sourcesOpen,
  tenantId,
  toggleSources,
}: MomentCardV2Props) {
  const { t } = useTranslation();
  const evidenceRefs = safeEvidenceRefs(item.evidence_refs);
  const rawSourceLabel = safeScalarString(item.source_label);
  const humanSourceMsg = localizeHumanSourceMessage(rawSourceLabel);
  const sourceLabel = humanSourceMsg
    ? t(humanSourceMsg)
    : rawSourceLabel || t(v2m.momentSourceReflections);
  const safeTitle = safeScalarString(item.title);
  const safeSummary = safeScalarString(item.summary);
  const safeTimestamp = safeScalarString(item.timestamp);
  const primaryAction = resolveMomentPrimaryAction(item, {
    currentTenantId: tenantId,
    fallbackOpenLabel: t(v2m.momentOpenSourceFallback),
    isLabEnabled,
    lifeAlchemyEnabled,
  });
  const sanitizedModel = expertMode ? sanitizeModelLabel(modelName) : "";
  const legacyDetail =
    evidenceRefs.length === 0 && typeof item.proof?.detail === "string"
      ? item.proof.detail.trim()
      : "";
  const hasExpandableSources =
    evidenceRefs.length > 0 || Boolean(legacyDetail) || Boolean(sanitizedModel);

  const overflowMenuItems: ActionMenuItem[] = [
    {
      disabled: isFeedbackPending || actionsDisabled,
      icon: <Icon icon={Clock01Icon} size={13} />,
      id: `${item.key}:follow_up_later`,
      label: t(v2m.momentActionSnooze8h),
      onSelect: () => onFeedback(item, "follow_up_later"),
      voiceRisk: "confirm",
    },
    {
      disabled: isFeedbackPending || actionsDisabled,
      icon: <Icon icon={Note01Icon} size={13} />,
      id: `${item.key}:keep_note`,
      label: t(v2m.momentActionSavePocketNote),
      onSelect: () => onFeedback(item, "keep_note"),
      voiceRisk: "confirm",
    },
    {
      disabled: isFeedbackPending || actionsDisabled,
      icon: <Icon icon={BellIcon} size={13} />,
      id: `${item.key}:tell_sooner`,
      label: t(v2m.momentActionTellSooner),
      onSelect: () => onFeedback(item, "tell_sooner"),
      voiceRisk: "confirm",
    },
    {
      disabled: isFeedbackPending || actionsDisabled,
      icon: <Icon icon={Tick02Icon} size={13} />,
      id: `${item.key}:acknowledge`,
      label: t(
        item.muted || item.snoozed_until
          ? v2m.momentActionRestore
          : v2m.momentActionMarkDone,
      ),
      onSelect: () => onFeedback(item, "acknowledge"),
      voiceRisk: "confirm",
    },
  ];

  const compactTitle = compactAriaTarget(safeTitle) || safeTitle;

  return (
    <li
      className="min-w-0 overflow-hidden rounded-xl border border-border bg-card p-4 transition-colors hover:border-border-hover sm:p-5"
      data-testid={`moment-card-${item.key}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {item.is_new ? (
            <span
              aria-label={t(m.editionNewBadge)}
              className="inline-block size-2 shrink-0 rounded-full bg-lake-500"
              role="img"
            />
          ) : null}
          <span className="rounded-md bg-app-surface-soft px-2 py-0.5 text-[11px] font-medium text-foreground">
            {sourceLabel}
          </span>
          {item.kind === "checkpoint_ready" ? (
            <StatusPill tone="warning">
              {t(m.momentReadyToVerifyBadge)}
            </StatusPill>
          ) : null}
          {item.kind === "work_failed" ? (
            <StatusPill tone="danger">{t(m.momentFailedBadge)}</StatusPill>
          ) : null}
          {item.muted ? (
            <StatusPill tone="neutral">{t(m.momentMutedBadge)}</StatusPill>
          ) : item.snoozed_until ? (
            <StatusPill tone="neutral">{t(m.momentSnoozedBadge)}</StatusPill>
          ) : null}
          <span className="text-xs tabular-nums text-muted-foreground">
            {formatMomentTime(safeTimestamp, locale)}
          </span>
        </div>

        {item.goal_id &&
        item.kind !== "goal_checkpoint" &&
        item.kind !== "goal_drift" &&
        item.kind !== "checkpoint_ready" ? (
          <Link
            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-app-surface-soft px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted"
            to={`/t/${encodeURIComponent(tenantId)}/goals?goal=${encodeURIComponent(item.goal_id)}`}
          >
            <Icon icon={Flag01Icon} size={11} />
            {t(m.navGoals)}
          </Link>
        ) : null}
      </div>

      <h3 className="mt-2.5 text-[15px] font-medium leading-snug text-foreground [overflow-wrap:anywhere]">
        {safeTitle}
      </h3>
      {safeSummary ? (
        <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
          {safeSummary}
        </p>
      ) : null}

      {hasExpandableSources ? (
        <MomentSourcesPanel
          collapseSourcesLabel={collapseSourcesLabel}
          evidenceRefs={evidenceRefs}
          legacyDetail={legacyDetail}
          lifeAlchemyEnabled={lifeAlchemyEnabled}
          onToggle={() => toggleSources(item.key)}
          sanitizedModel={sanitizedModel}
          sourcesOpen={sourcesOpen}
          tenantId={tenantId}
        />
      ) : null}

      <div className="mt-3.5 flex flex-col gap-2 border-t border-border/70 pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {primaryAction ? (
              primaryAction.kind === "delegate" ? (
                <Button
                  className="rounded-lg"
                  data-testid="moment-primary-delegate"
                  data-voice-risk="never"
                  disabled={actionsDisabled}
                  loading={isDelegating}
                  onClick={() => onDelegatePrompt(item, primaryAction.prompt)}
                  size="compact"
                  tone="primary"
                  type="button"
                >
                  {isDelegating ? null : <Icon icon={SentIcon} size={12} />}
                  {primaryAction.label}
                </Button>
              ) : (
                <Link
                  className={buttonClassName({
                    className: "rounded-lg",
                    size: "compact",
                    tone: "secondary",
                  })}
                  to={primaryAction.to}
                >
                  {primaryAction.label}
                  <Icon icon={ArrowRight01Icon} size={12} />
                </Link>
              )
            ) : null}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {!item.muted ? (
              <button
                aria-label={t(v2m.momentLessLikeThisAria, {
                  title: compactTitle,
                })}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-app-surface-soft px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:border-border-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                data-testid="moment-less-like-this"
                data-voice-risk="confirm"
                disabled={isFeedbackPending || actionsDisabled}
                onClick={() => onFeedback(item, "stay_silent")}
                type="button"
              >
                <Icon icon={BellOffIcon} size={12} />
                {t(v2m.momentLessLikeThis)}
              </button>
            ) : (
              <button
                className="inline-flex items-center gap-1 rounded-md border border-border bg-app-surface-soft px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:border-border-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                data-voice-risk="confirm"
                disabled={isFeedbackPending || actionsDisabled}
                onClick={() => onFeedback(item, "acknowledge")}
                type="button"
              >
                <Icon icon={Tick02Icon} size={12} />
                {t(v2m.momentActionRestore)}
              </button>
            )}

            <ActionMenu
              buttonClassName="inline-flex size-7 items-center justify-center rounded-md border border-border bg-card text-muted-foreground transition-colors hover:border-border-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-voice-readonly=""
              items={overflowMenuItems}
              label={t(v2m.momentMoreActionsAria, { title: compactTitle })}
              menuClassName="app-popover-card fixed z-[100] w-52 p-1"
              placement="bottom-end"
              trigger={<Icon icon={MoreHorizontalIcon} size={14} />}
            />
          </div>
        </div>

        <MomentFeedbackFooter
          actionsDisabled={actionsDisabled}
          editionDay={editionDay}
          editionIdentity={editionIdentity}
          feedbackNotice={feedbackNotice}
          isFeedbackPending={isFeedbackPending}
          item={item}
          onCancelPromoteRule={onCancelPromoteRule}
          onFeedback={onFeedback}
          onPromoteRuleDraftChange={onPromoteRuleDraftChange}
          onPromoteRuleSubmit={onPromoteRuleSubmit}
          onStartPromoteRule={onStartPromoteRule}
          promotingRule={promotingRule}
          sourceLabel={sourceLabel}
        />
      </div>
    </li>
  );
}

export function MomentsOverflowSection({
  count,
  expanded,
  onToggle,
  renderItems,
}: {
  readonly count: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly renderItems: () => React.ReactNode;
}) {
  const { t } = useTranslation();
  if (count <= 0) return null;
  return (
    <div className="flex flex-col gap-3">
      <button
        aria-expanded={expanded}
        className="flex w-full items-center justify-between gap-2 rounded-xl border border-border/80 bg-app-surface-soft/70 px-4 py-2.5 text-xs font-medium text-muted-foreground transition-colors hover:border-border-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="moments-overflow-toggle"
        data-voice-readonly=""
        onClick={onToggle}
        type="button"
      >
        <span>
          {t(
            expanded ? v2m.momentsOverflowCollapse : v2m.momentsOverflowToggle,
            {
              count,
            },
          )}
        </span>
        <Icon icon={expanded ? ArrowUp01Icon : ArrowDown01Icon} size={13} />
      </button>
      {expanded ? (
        <ol className="flex min-w-0 flex-col gap-3">{renderItems()}</ol>
      ) : null}
    </div>
  );
}
