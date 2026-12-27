// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)

import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Clock01Icon,
  Delete02Icon,
  Shield01Icon,
  SparklesIcon,
  SquareLock02Icon,
  SquareUnlock02Icon,
  Undo02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import {
  AGENT_INFO_CARD_SURFACE_CLASS,
  AGENT_INFO_SECTION_INSET_CLASS,
} from "@/features/rooms/task-sidebar/right-sidebar-layout";
import { formatLocale } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/date-format";

import {
  getDesktopSoulGrowthBridge,
  hasRecentSoulGrowthTrait,
  normalizeSoulGrowthAgentState,
  normalizeSoulGrowthConfig,
  normalizeSoulGrowthStatus,
  SOUL_GROWTH_CADENCE_OPTIONS,
  soulGrowthQueryKey,
  type SoulGrowthOutcome,
  type SoulGrowthRunNowOutcome,
  type SoulGrowthStatusResponse,
  type SoulGrowthTraitItem,
} from "./soul-growth-client";
import { soulGrowthMessages as m } from "./soul-growth.messages";

export interface SoulGrowthCardProps {
  readonly tenantId: string;
  readonly agentId: string;
  /** `"anotherme"` displays the explicit separation note from hard rules on My Rules. */
  readonly context?: "anotherme" | "helper";
  /** Compact inset styling for narrow right-sidebar panels such as Agent Info. */
  readonly compact?: boolean;
}

interface FeedbackBanner {
  readonly tone: "neutral" | "success" | "warning" | "danger";
  readonly text: string;
}

const CADENCE_LABEL: Record<
  (typeof SOUL_GROWTH_CADENCE_OPTIONS)[number],
  Message<string>
> = {
  3: m.cadenceEvery3Days,
  7: m.cadenceEvery7Days,
  14: m.cadenceEvery14Days,
  30: m.cadenceEvery30Days,
};

const OUTCOME_LABEL: Record<SoulGrowthOutcome, Message<string>> = {
  added: m.outcomeAdded,
  replaced: m.outcomeReplaced,
  unchanged: m.outcomeUnchanged,
  skipped_airgap: m.outcomeSkippedAirgap,
  failed: m.outcomeFailed,
};

function resolveOutcomeMessage(outcome: unknown): Message<string> | undefined {
  if (typeof outcome === "string" && Object.hasOwn(OUTCOME_LABEL, outcome)) {
    return OUTCOME_LABEL[outcome as SoulGrowthOutcome];
  }
  return undefined;
}

function selectClosestCadenceValue(everyDays: unknown): string {
  if (typeof everyDays !== "number" || !Number.isFinite(everyDays)) {
    return String(SOUL_GROWTH_CADENCE_OPTIONS[0]);
  }
  const exact = SOUL_GROWTH_CADENCE_OPTIONS.find(
    (option) => option === everyDays,
  );
  if (exact !== undefined) return String(exact);
  let closest: number = SOUL_GROWTH_CADENCE_OPTIONS[0];
  let smallestDiff = Math.abs(everyDays - closest);
  for (const option of SOUL_GROWTH_CADENCE_OPTIONS) {
    const diff = Math.abs(everyDays - option);
    if (diff < smallestDiff) {
      closest = option;
      smallestDiff = diff;
    }
  }
  return String(closest);
}

function mapRunNowFeedback(
  outcome: SoulGrowthRunNowOutcome | undefined,
  t: ReturnType<typeof useT>,
): FeedbackBanner {
  switch (outcome) {
    case "added":
      return { tone: "success", text: t(m.feedbackAdded) };
    case "replaced":
      return { tone: "success", text: t(m.feedbackReplaced) };
    case "unchanged":
      return { tone: "neutral", text: t(m.feedbackUnchanged) };
    case "insufficient_messages":
      return { tone: "neutral", text: t(m.feedbackInsufficientMessages) };
    case "airgap_no_local_model":
      return { tone: "warning", text: t(m.feedbackAirgapNoLocalModel) };
    case "failed":
    default:
      return { tone: "danger", text: t(m.feedbackFailed) };
  }
}

/**
 * Lightweight, Raycast-polished card for an assistant's auto-evolved working
 * chemistry (`soul-growth-lingerx`). Reads and mutates strictly via the local
 * Desktop preload bridge (`window.lingerDesktop.soulGrowth`) and degrades
 * gracefully in plain browser sessions without errors.
 */
export function SoulGrowthCard(props: SoulGrowthCardProps) {
  return (
    <ScopedSoulGrowthCard
      key={JSON.stringify([props.tenantId, props.agentId])}
      {...props}
    />
  );
}

function ScopedSoulGrowthCard({
  agentId,
  compact = false,
  context = "helper",
  tenantId,
}: SoulGrowthCardProps) {
  const t = useT();
  const headingId = useId();
  const replacedPanelId = useId();
  const queryClient = useQueryClient();
  const bridge = getDesktopSoulGrowthBridge();

  const [feedback, setFeedback] = useState<FeedbackBanner | null>(null);
  const [replacedOpen, setReplacedOpen] = useState(false);
  const [pendingTraitId, setPendingTraitId] = useState<string | null>(null);
  const actionInFlightRef = useRef(false);
  const cardRef = useRef<HTMLElement>(null);
  const tenantKey = ["soul-growth-lingerx", tenantId];
  const queryKey = soulGrowthQueryKey(tenantId, agentId);

  const statusQuery = useQuery({
    queryKey,
    queryFn: async () =>
      normalizeSoulGrowthStatus(
        await bridge!.getStatus({ tenantId, agentId }),
        { tenantId, agentId },
      ),
    enabled: Boolean(bridge && tenantId && agentId),
    retry: false,
    staleTime: 15_000,
  });

  function captureStatus() {
    const query = queryClient.getQueryCache().find({ queryKey });
    return { query, updates: query?.state.dataUpdateCount };
  }

  function applyStatus(
    rawStatus: unknown,
    start: ReturnType<typeof captureStatus> | undefined,
  ) {
    const current = captureStatus();
    if (!start?.query || start.query !== current.query) return;
    // Another card may have saved newer habits or tenant settings in the meantime.
    if (current.updates !== start.updates) {
      void queryClient.invalidateQueries({ queryKey, exact: true });
      return;
    }
    const status = normalizeSoulGrowthStatus(rawStatus, { tenantId, agentId });
    if (!status) {
      void queryClient.invalidateQueries({ queryKey, exact: true });
      return;
    }
    // A background read started before this write may resolve after it.
    void queryClient.cancelQueries({ queryKey, exact: true });
    queryClient.setQueryData(queryKey, status);
  }

  const updateConfigMutation = useMutation({
    scope: { id: JSON.stringify(tenantKey) },
    mutationFn: (action: "toggle" | { everyDays: number }) => {
      // A queued toggle must use the preceding save's result, not the click-time value.
      const current = queryClient.getQueryData<SoulGrowthStatusResponse | null>(
        queryKey,
      );
      if (!cardRef.current || !current)
        throw new Error("Reflection card closed");
      const currentConfig = normalizeSoulGrowthConfig(current.config);
      return bridge!.updateConfig({
        tenantId,
        ...(action === "toggle" ? { enabled: !currentConfig.enabled } : action),
      });
    },
    onSuccess: (nextConfig) => {
      void queryClient.cancelQueries({ queryKey: tenantKey });
      queryClient.setQueriesData<SoulGrowthStatusResponse | null>(
        { queryKey: tenantKey },
        (prev) =>
          prev
            ? {
                ...prev,
                config: normalizeSoulGrowthConfig(
                  nextConfig,
                  normalizeSoulGrowthConfig(prev.config),
                ),
              }
            : prev,
      );
      // Restart canceled first reads that had no cached status to update.
      void queryClient.refetchQueries({
        queryKey: tenantKey,
        type: "active",
        predicate: (query) => query.state.status === "pending",
      });
      setFeedback(null);
    },
    onError: () => {
      setFeedback({ tone: "danger", text: t(m.feedbackActionFailed) });
    },
    onSettled: () => {
      actionInFlightRef.current = false;
    },
  });

  const runNowMutation = useMutation({
    mutationFn: () => bridge!.runNow({ tenantId, agentId }),
    onMutate: captureStatus,
    onSuccess: (result, _variables, start) => {
      applyStatus(result?.status, start);
      setFeedback(mapRunNowFeedback(result?.outcome, t));
    },
    onError: () => {
      setFeedback({ tone: "danger", text: t(m.feedbackFailed) });
    },
    onSettled: () => {
      actionInFlightRef.current = false;
    },
  });

  const deleteTraitMutation = useMutation({
    mutationFn: (traitId: string) =>
      bridge!.deleteTrait({ tenantId, agentId, traitId }),
    onMutate: captureStatus,
    onSuccess: (result, _variables, start) => {
      applyStatus(result?.status, start);
      setFeedback(null);
    },
    onError: () => {
      setFeedback({ tone: "danger", text: t(m.feedbackActionFailed) });
    },
    onSettled: () => {
      setPendingTraitId(null);
      actionInFlightRef.current = false;
    },
  });

  const toggleLockMutation = useMutation({
    mutationFn: (traitId: string) =>
      bridge!.toggleLockTrait({ tenantId, agentId, traitId }),
    onMutate: captureStatus,
    onSuccess: (result, _variables, start) => {
      applyStatus(result?.status, start);
      setFeedback(null);
    },
    onError: () => {
      setFeedback({ tone: "danger", text: t(m.feedbackActionFailed) });
    },
    onSettled: () => {
      setPendingTraitId(null);
      actionInFlightRef.current = false;
    },
  });

  const restoreReplacedMutation = useMutation({
    mutationFn: () => bridge!.restoreReplacedTrait({ tenantId, agentId }),
    onMutate: captureStatus,
    onSuccess: (result, _variables, start) => {
      applyStatus(result?.status, start);
      if (result?.restored) {
        setReplacedOpen(false);
        setFeedback({ tone: "success", text: t(m.feedbackRestored) });
      } else if (result?.reason === "all_locked") {
        setFeedback({
          tone: "warning",
          text: t(m.feedbackRestoreUnavailable),
        });
      }
    },
    onError: () => {
      setFeedback({ tone: "danger", text: t(m.feedbackActionFailed) });
    },
    onSettled: () => {
      actionInFlightRef.current = false;
    },
  });

  const anyBusy =
    updateConfigMutation.isPending ||
    runNowMutation.isPending ||
    deleteTraitMutation.isPending ||
    toggleLockMutation.isPending ||
    restoreReplacedMutation.isPending;

  function handleToggleEnabled() {
    if (!bridge || anyBusy || actionInFlightRef.current || !statusQuery.data) {
      return;
    }
    actionInFlightRef.current = true;
    updateConfigMutation.mutate("toggle");
  }

  function handleCadenceChange(rawValue: string) {
    if (!bridge || anyBusy || actionInFlightRef.current) return;
    const days = Number(rawValue);
    if (!Number.isFinite(days)) return;
    actionInFlightRef.current = true;
    updateConfigMutation.mutate({ everyDays: days });
  }

  function handleRunNow() {
    if (!bridge || anyBusy || actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setFeedback(null);
    runNowMutation.mutate();
  }

  function handleToggleLock(traitId: string) {
    if (!bridge || anyBusy || actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setPendingTraitId(traitId);
    toggleLockMutation.mutate(traitId);
  }

  function handleDeleteTrait(traitId: string) {
    if (!bridge || anyBusy || actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setPendingTraitId(traitId);
    deleteTraitMutation.mutate(traitId);
  }

  function handleRestoreReplaced() {
    if (!bridge || anyBusy || actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    restoreReplacedMutation.mutate();
  }

  const data = statusQuery.data;
  const config = normalizeSoulGrowthConfig(data?.config);
  const state = normalizeSoulGrowthAgentState(data?.state);
  const traits: readonly SoulGrowthTraitItem[] = Array.isArray(data?.traits)
    ? data.traits.filter(
        (item): item is SoulGrowthTraitItem =>
          Boolean(item) &&
          typeof item.id === "string" &&
          typeof item.text === "string",
      )
    : [];
  const hasNewBadge = hasRecentSoulGrowthTrait(data);
  const replacedTrait = state.replacedTrait;
  const replacedAt = state.replacedAt;
  const lastCheckedFormatted = state.lastRunAt
    ? formatDateTime(state.lastRunAt, undefined, formatLocale())
    : "";
  const outcomeMessage = resolveOutcomeMessage(state.outcome);

  const surfaceClass = compact
    ? `flex flex-col gap-3 px-4 py-3.5 ${AGENT_INFO_CARD_SURFACE_CLASS}`
    : "flex flex-col gap-4 rounded-2xl border border-border/70 bg-card p-5 shadow-outline sm:p-6";

  const wrapperClass = compact ? AGENT_INFO_SECTION_INSET_CLASS : undefined;

  return (
    <section
      ref={cardRef}
      aria-labelledby={headingId}
      className={wrapperClass}
      data-soul-growth-agent={agentId}
      data-testid="soul-growth-card"
    >
      <div className={surfaceClass}>
        <header className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span
                aria-hidden="true"
                className="inline-flex size-6 shrink-0 items-center justify-center rounded-lg bg-secondary text-foreground"
              >
                <Icon icon={SparklesIcon} size={14} />
              </span>
              <h2
                className={cn(
                  "font-medium text-foreground [overflow-wrap:anywhere]",
                  compact ? "text-xs" : "text-sm",
                )}
                id={headingId}
              >
                {t(m.cardTitle)}
              </h2>
              {hasNewBadge ? (
                <StatusPill tone="info">
                  <span data-testid="soul-growth-new-badge">
                    {t(m.newTraitBadge)}
                  </span>
                </StatusPill>
              ) : null}
            </div>
            {data ? (
              <span
                className="shrink-0 text-xs tabular-nums text-muted-foreground"
                data-testid="soul-growth-count"
              >
                {t(m.statusCount, { count: traits.length })}
              </span>
            ) : null}
          </div>
          <p
            className={cn(
              "leading-relaxed text-muted-foreground [overflow-wrap:anywhere]",
              compact ? "text-xs" : "text-sm",
            )}
          >
            {t(m.cardDescription)}
          </p>
        </header>

        {context === "anotherme" ? (
          <div
            className="flex items-start gap-2 rounded-xl border border-border/60 bg-muted/40 px-3 py-2 text-xs leading-5 text-muted-foreground"
            data-testid="soul-growth-boundary-note"
          >
            <Icon
              className="mt-0.5 shrink-0 text-muted-foreground"
              icon={Shield01Icon}
              size={14}
            />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {t(m.anotherMeBoundaryNote)}
            </span>
          </div>
        ) : null}

        {!bridge ? (
          <p
            className="rounded-xl border border-border/60 bg-muted/30 px-3.5 py-2.5 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]"
            data-testid="soul-growth-browser-fallback"
          >
            {t(m.browserOnlyNotice)}
          </p>
        ) : statusQuery.isPending ? (
          <div
            aria-busy="true"
            className="flex flex-col gap-2"
            data-testid="soul-growth-loading"
            role="status"
          >
            <Skeleton className="h-9 w-full rounded-lg" />
            <Skeleton className="h-14 w-full rounded-lg" />
          </div>
        ) : statusQuery.isError || !data ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/60 bg-muted/30 px-3.5 py-2.5"
            data-testid="soul-growth-load-error"
            role="alert"
          >
            <span className="text-xs text-(--app-status-danger-text)">
              {t(m.loadFailed)}
            </span>
            <Button
              onClick={() => void statusQuery.refetch()}
              size="compact"
              tone="secondary"
            >
              {t(m.retryAction)}
            </Button>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/60 bg-muted/30 px-3 py-2">
              <div className="flex items-center gap-2">
                <button
                  aria-checked={config.enabled}
                  aria-label={t(m.autoGrowToggleAria)}
                  className={cn(
                    "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                    config.enabled
                      ? "border-primary bg-primary"
                      : "border-border bg-muted",
                  )}
                  data-testid="soul-growth-enabled-switch"
                  disabled={anyBusy}
                  onClick={handleToggleEnabled}
                  role="switch"
                  type="button"
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "pointer-events-none block size-3.5 rounded-full bg-background shadow-xs transition-transform",
                      config.enabled ? "translate-x-4.5" : "translate-x-0.5",
                    )}
                  />
                </button>
                <span className="text-xs font-medium text-foreground">
                  {t(m.autoGrowLabel)}
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                <span className="sr-only">{t(m.cadenceLabel)}</span>
                <Select
                  aria-label={t(m.cadenceSelectAria)}
                  disabled={anyBusy}
                  onValueChange={handleCadenceChange}
                  value={selectClosestCadenceValue(config.everyDays)}
                  variant="pill"
                >
                  {SOUL_GROWTH_CADENCE_OPTIONS.map((days) => (
                    <SelectItem key={days} value={String(days)}>
                      {t(CADENCE_LABEL[days])}
                    </SelectItem>
                  ))}
                </Select>
              </div>

              <Button
                className="ml-auto max-sm:ml-0"
                data-testid="soul-growth-reflect-now"
                disabled={anyBusy}
                loading={runNowMutation.isPending}
                onClick={handleRunNow}
                size="compact"
                tone="secondary"
              >
                {runNowMutation.isPending ? null : (
                  <Icon icon={SparklesIcon} size={13} />
                )}
                <span>
                  {t(
                    runNowMutation.isPending
                      ? m.reflectingNowAction
                      : m.reflectNowAction,
                  )}
                </span>
              </Button>
            </div>

            {feedback ? (
              <div
                className={cn(
                  "rounded-xl border px-3 py-2 text-xs leading-5 [overflow-wrap:anywhere]",
                  feedback.tone === "success" &&
                    "border-border/60 bg-(--app-status-success-surface) text-(--app-status-success-text)",
                  feedback.tone === "warning" &&
                    "border-border/60 bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
                  feedback.tone === "danger" &&
                    "border-destructive/30 bg-(--app-danger-hover) text-(--app-status-danger-text)",
                  feedback.tone === "neutral" &&
                    "border-border/60 bg-muted/40 text-muted-foreground",
                )}
                data-testid="soul-growth-feedback"
                role={feedback.tone === "danger" ? "alert" : "status"}
              >
                {feedback.text}
              </div>
            ) : null}

            {traits.length === 0 ? (
              <p
                className="rounded-xl border border-dashed border-border/70 px-3.5 py-4 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]"
                data-testid="soul-growth-empty"
              >
                {t(m.emptyState)}
              </p>
            ) : (
              <ul
                className="flex flex-col divide-y divide-border/70 rounded-xl border border-border/60 bg-background/50"
                data-testid="soul-growth-trait-list"
              >
                {traits.map((trait) => {
                  const rowBusy = pendingTraitId === trait.id;
                  return (
                    <li
                      className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-start sm:justify-between"
                      data-locked={trait.locked ? "true" : "false"}
                      data-testid="soul-growth-trait-row"
                      key={trait.id}
                    >
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-2xs tabular-nums text-muted-foreground">
                            {trait.date}
                          </span>
                          {trait.locked ? (
                            <StatusPill tone="neutral">
                              {t(m.lockedBadge)}
                            </StatusPill>
                          ) : null}
                        </div>
                        <p className="min-w-0 text-xs leading-5 text-foreground [overflow-wrap:anywhere] sm:text-sm">
                          {trait.text}
                        </p>
                      </div>

                      <div className="flex shrink-0 items-center justify-end gap-1">
                        <Button
                          aria-label={t(
                            trait.locked ? m.unlockTraitAria : m.lockTraitAria,
                            { trait: trait.text },
                          )}
                          aria-pressed={trait.locked}
                          disabled={anyBusy}
                          loading={rowBusy && toggleLockMutation.isPending}
                          onClick={() => handleToggleLock(trait.id)}
                          size="compactIcon"
                          tone={trait.locked ? "subtle" : "ghost"}
                        >
                          <Icon
                            icon={
                              trait.locked
                                ? SquareLock02Icon
                                : SquareUnlock02Icon
                            }
                            size={14}
                          />
                        </Button>
                        <Button
                          aria-label={t(m.deleteTraitAria, {
                            trait: trait.text,
                          })}
                          data-voice-risk="never"
                          disabled={anyBusy}
                          loading={rowBusy && deleteTraitMutation.isPending}
                          onClick={() => handleDeleteTrait(trait.id)}
                          size="compactIcon"
                          tone="ghost"
                        >
                          <Icon icon={Delete02Icon} size={14} />
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {replacedTrait ? (
              <div
                className="rounded-xl border border-border/50 bg-muted/25 px-3 py-2 text-xs text-muted-foreground"
                data-testid="soul-growth-replaced-footnote"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    aria-controls={replacedPanelId}
                    aria-expanded={replacedOpen}
                    aria-label={t(m.replacedToggleAria)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => setReplacedOpen((open) => !open)}
                    type="button"
                  >
                    <Icon
                      className="shrink-0"
                      icon={replacedOpen ? ArrowDown01Icon : ArrowRight01Icon}
                      size={13}
                    />
                    <span className="truncate">
                      {t(m.replacedFootnotePrefix)} {replacedTrait}
                    </span>
                  </button>
                  <Button
                    data-testid="soul-growth-restore-replaced"
                    disabled={anyBusy}
                    loading={restoreReplacedMutation.isPending}
                    onClick={handleRestoreReplaced}
                    size="compact"
                    tone="ghost"
                  >
                    {restoreReplacedMutation.isPending ? null : (
                      <Icon icon={Undo02Icon} size={13} />
                    )}
                    <span>{t(m.restoreReplacedAction)}</span>
                  </Button>
                </div>
                {replacedOpen ? (
                  <div
                    className="mt-2 border-t border-border/50 pt-2 leading-5 text-muted-foreground [overflow-wrap:anywhere]"
                    id={replacedPanelId}
                  >
                    {replacedAt ? (
                      <span className="mr-2 tabular-nums">{replacedAt}</span>
                    ) : null}
                    <span>{replacedTrait}</span>
                  </div>
                ) : null}
              </div>
            ) : null}

            <footer
              className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-2xs text-muted-foreground"
              data-testid="soul-growth-footer"
            >
              <span className="inline-flex items-center gap-1 tabular-nums">
                <Icon icon={Clock01Icon} size={12} />
                <span>
                  {lastCheckedFormatted
                    ? t(m.statusLastChecked, { time: lastCheckedFormatted })
                    : t(m.statusNeverChecked)}
                </span>
              </span>
              {outcomeMessage ? (
                <span
                  className="tabular-nums"
                  data-testid="soul-growth-outcome"
                >
                  {t(outcomeMessage)}
                </span>
              ) : null}
            </footer>
          </>
        )}
      </div>
    </section>
  );
}
