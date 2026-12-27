import {
  ArrowUpRight01Icon,
  Clock01Icon,
  RefreshIcon,
  StopIcon,
} from "@hugeicons/core-free-icons";
import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import {
  invalidateRoutineQueries,
  routineRunsQueryKey,
} from "@/features/rooms/room-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubRoutine,
  TeamHubRoutineRun,
  TeamHubRoutineRunPage,
  TeamHubRoutineRunTriggerKind,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { routinesGuardrailsMessages as gm } from "./routines-guardrails.messages";
import {
  formatTabularDateTime,
  isPendingApprovalOverlapReceipt,
  isQuotaGuardReceipt,
  parseQuotaGuardDetail,
  routineDisplayName,
} from "./routines-model";
import { routinesHubMessages as hm } from "./routines-page.messages";
import { routineRunsMessages as m } from "./routine-runs.messages";

export interface RoutineRunsDrawerProps {
  readonly client: TeamHubClient;
  readonly onClose: () => void;
  readonly roomArchived?: boolean;
  readonly routine: TeamHubRoutine;
  readonly tenantId: string;
}

const RUNS_PAGE_LIMIT = 20;
const CANCELING_POLL_INTERVAL_MS = 2_500;
const RUNNING_POLL_INTERVAL_MS = 5_000;
const MAX_CONVERGENCE_POLLS = 24;

const TERMINAL_RUN_STATUSES = new Set<string>([
  "succeeded",
  "failed",
  "failed_missing_source",
  "skipped_precheck",
  "skipped_overlap",
  "skipped_missed_grace",
  "skipped_inactive",
  "skipped_closed",
  "skipped_quiet",
  "canceled",
]);

export function isTerminalRoutineRunStatus(status: string): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}

/**
 * Merges a newly received RoutineRun (such as an async 202 cancellation ack)
 * onto an existing cached row without letting a stale or non-terminal response
 * regress an already-converged terminal status or newer `updated_at`.
 */
export function mergeRoutineRunUpdate(
  existing: TeamHubRoutineRun,
  incoming: TeamHubRoutineRun,
): TeamHubRoutineRun {
  const existingTerminal = isTerminalRoutineRunStatus(existing.status);
  const incomingTerminal = isTerminalRoutineRunStatus(incoming.status);
  if (existingTerminal && !incomingTerminal) {
    return existing;
  }
  if (incomingTerminal && !existingTerminal) {
    return incoming;
  }
  const existingMs = Date.parse(existing.updated_at);
  const incomingMs = Date.parse(incoming.updated_at);
  if (!Number.isNaN(existingMs) && !Number.isNaN(incomingMs)) {
    if (incomingMs < existingMs) {
      return existing;
    }
    if (
      incomingMs === existingMs &&
      existing.cancellation_requested_at &&
      !incoming.cancellation_requested_at
    ) {
      return existing;
    }
  }
  return incoming;
}

const TRIGGER_LABELS: Record<TeamHubRoutineRunTriggerKind, Message<string>> = {
  scheduled: m.triggerScheduled,
  manual: m.triggerManual,
  once_wait: m.triggerOnceWait,
  watch_pr: m.triggerWatchPr,
  webhook: m.triggerWebhook,
  app_listener: m.triggerAppListener,
  event_listener: m.triggerEventListener,
};

function runStatusPresentation(run: TeamHubRoutineRun): {
  label: Message<string>;
  tone: "danger" | "info" | "neutral" | "success" | "warning";
} {
  if (run.status === "running" && run.cancellation_requested_at) {
    return { label: m.statusCanceling, tone: "warning" };
  }
  if (run.status === "skipped_precheck" && isQuotaGuardReceipt(run.summary)) {
    const parsed = parseQuotaGuardDetail(run.summary);
    return {
      label: parsed?.unrescheduled
        ? gm.quotaGuardSkippedBadge
        : gm.quotaGuardBadge,
      tone: "warning",
    };
  }
  if (
    run.status === "skipped_overlap" &&
    isPendingApprovalOverlapReceipt(run.summary)
  ) {
    return { label: gm.skippedPendingApprovalBadge, tone: "warning" };
  }
  switch (run.status) {
    case "running":
      return { label: m.statusRunning, tone: "info" };
    case "succeeded":
      return { label: m.statusSucceeded, tone: "success" };
    case "failed":
      return { label: m.statusFailed, tone: "danger" };
    case "failed_missing_source":
      return { label: m.statusFailedMissingSource, tone: "danger" };
    case "skipped_precheck":
      return { label: m.statusSkippedPrecheck, tone: "warning" };
    case "skipped_overlap":
      return { label: m.statusSkippedOverlap, tone: "warning" };
    case "skipped_missed_grace":
      return { label: m.statusSkippedMissedGrace, tone: "warning" };
    case "skipped_inactive":
      return { label: m.statusSkippedInactive, tone: "neutral" };
    case "skipped_closed":
      return { label: m.statusSkippedClosed, tone: "neutral" };
    case "skipped_quiet":
      return { label: m.statusSkippedQuiet, tone: "neutral" };
    case "canceled":
      return { label: m.statusCanceled, tone: "neutral" };
    default:
      return { label: m.statusUnknown, tone: "neutral" };
  }
}

const REDACTED_TOKEN_PATTERN =
  /\b(?:wh_[a-zA-Z0-9_-]{8,}|xox[abprs]-[a-zA-Z0-9-]+|gh[pousr]_[a-zA-Z0-9_]+|lin_api_[a-zA-Z0-9_-]+|Bearer\s+\S+)\b|\/ingest\/[^\s,;)]+/giu;

function sanitizeDeliveryDetail(detail: string | undefined): string {
  if (!detail) return "";
  return detail.replace(REDACTED_TOKEN_PATTERN, "[redacted]").trim();
}

function externalDeliveryPresentation(
  status: NonNullable<TeamHubRoutineRun["external_delivery_status"]>,
): {
  label: Message<string>;
  tone: "danger" | "info" | "neutral" | "success" | "warning";
} {
  switch (status) {
    case "delivered":
      return { label: m.externalDeliveryDelivered, tone: "success" };
    case "pending":
      return { label: m.externalDeliveryPending, tone: "info" };
    case "failed":
      return { label: m.externalDeliveryFailed, tone: "danger" };
    case "blocked_airgap":
      return { label: m.externalDeliveryBlockedAirgap, tone: "warning" };
    case "blocked_forbidden":
      return { label: m.externalDeliveryBlockedForbidden, tone: "warning" };
    default:
      return { label: m.statusUnknown, tone: "neutral" };
  }
}

function formatDuration(
  startedAt: string,
  finishedAt: string | undefined,
  nowMs: number,
  t: ReturnType<typeof useTranslation>["t"],
): string | null {
  const startMs = Date.parse(startedAt);
  if (Number.isNaN(startMs)) return null;
  const endMs = finishedAt ? Date.parse(finishedAt) : nowMs;
  if (Number.isNaN(endMs)) return null;
  const totalSec = Math.max(0, Math.round((endMs - startMs) / 1000));
  if (totalSec < 60) {
    return t(m.durationSeconds, { count: totalSec });
  }
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) {
    return t(m.durationMinutes, { minutes: totalMin, seconds: remSec });
  }
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return t(m.durationHours, { hours, minutes: remMin });
}

function formatGuardrailSummary(
  run: TeamHubRoutineRun,
  locale: string,
  t: ReturnType<typeof useTranslation>["t"],
): string | null {
  if (run.status === "skipped_precheck" && isQuotaGuardReceipt(run.summary)) {
    const parsed = parseQuotaGuardDetail(run.summary);
    if (parsed?.usedPercent !== undefined) {
      const threshold = parsed.thresholdPercent ?? 90;
      if (parsed.unrescheduled) {
        return t(gm.quotaGuardDetailUnrescheduled, {
          used: parsed.usedPercent,
          threshold,
        });
      }
      if (parsed.resetsAt) {
        return t(
          parsed.isRetry
            ? gm.quotaGuardDetailRetry
            : gm.quotaGuardDetailWithReset,
          {
            used: parsed.usedPercent,
            threshold,
            reset: formatTabularDateTime(parsed.resetsAt, locale),
          },
        );
      }
      return t(gm.quotaGuardDetailNoReset, {
        used: parsed.usedPercent,
        threshold,
      });
    }
    return t(
      parsed?.unrescheduled
        ? gm.quotaGuardDetailUnrescheduledFallback
        : gm.quotaGuardDetailFallback,
    );
  }
  if (
    run.status === "skipped_overlap" &&
    isPendingApprovalOverlapReceipt(run.summary)
  ) {
    return t(gm.skippedPendingApprovalSummary);
  }
  return null;
}

export default function RoutineRunsDrawerContent({
  client,
  onClose,
  roomArchived = false,
  routine,
  tenantId,
}: RoutineRunsDrawerProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const queryClient = useQueryClient();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [actionError, setActionError] = useState<string | null>(null);
  const [cancelingIds, setCancelingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const cancelingIdsRef = useRef<Set<string>>(new Set());

  const queryKey = routineRunsQueryKey(tenantId, routine.id);
  const runsQuery = useInfiniteQuery({
    getNextPageParam: (lastPage: TeamHubRoutineRunPage) =>
      lastPage.page?.has_more && lastPage.page.next_cursor
        ? lastPage.page.next_cursor
        : undefined,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      teamHubData(
        client.api.GET("/v0/routines/{routineId}/runs", {
          params: {
            path: { routineId: routine.id },
            query: {
              limit: RUNS_PAGE_LIMIT,
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    queryKey,
    staleTime: 3_000,
  });

  const runs: TeamHubRoutineRun[] = [];
  const seenIds = new Set<string>();
  for (const page of runsQuery.data?.pages ?? []) {
    for (const item of Array.isArray(page?.items) ? page.items : []) {
      if (item && item.id && !seenIds.has(item.id)) {
        seenIds.add(item.id);
        runs.push(item);
      }
    }
  }

  const hasActiveRunning = runs.some((run) => run.status === "running");
  const hasCancelingRun = runs.some(
    (run) => run.status === "running" && Boolean(run.cancellation_requested_at),
  );

  // Bounded convergence fallback while the drawer is open and displays any
  // in-flight or canceling run. Pauses while the tab is hidden and stops
  // automatically once all runs reach a terminal state, after
  // MAX_CONVERGENCE_POLLS, or on drawer unmount.
  useEffect(() => {
    if (!hasActiveRunning) return;
    const intervalMs = hasCancelingRun
      ? CANCELING_POLL_INTERVAL_MS
      : RUNNING_POLL_INTERVAL_MS;
    const targetQueryKey = routineRunsQueryKey(tenantId, routine.id);
    let polls = 0;
    let timer: number | undefined;

    const stop = () => {
      if (timer === undefined) return;
      window.clearInterval(timer);
      timer = undefined;
    };

    const tick = () => {
      polls += 1;
      setNowMs(Date.now());
      void queryClient.invalidateQueries({
        queryKey: targetQueryKey,
        refetchType: "active",
      });
      if (polls >= MAX_CONVERGENCE_POLLS) {
        stop();
      }
    };

    const start = () => {
      if (timer !== undefined || polls >= MAX_CONVERGENCE_POLLS) return;
      timer = window.setInterval(tick, intervalMs);
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        stop();
      } else if (polls < MAX_CONVERGENCE_POLLS) {
        tick();
        start();
      }
    };

    if (!document.hidden) {
      start();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [hasActiveRunning, hasCancelingRun, queryClient, routine.id, tenantId]);

  const cancelRunMutation = useMutation({
    mutationFn: async (runId: string) => {
      const result = await client.api.POST(
        "/v0/routines/{routineId}/runs/{runId}/cancel",
        {
          params: { path: { routineId: routine.id, runId } },
        },
      );
      const run = await teamHubData(Promise.resolve(result));
      return {
        run,
        status: result.response.status,
      };
    },
    onError: async (cause) => {
      const message =
        cause instanceof Error && cause.message
          ? cause.message
          : t(m.cancelRunFailed);
      setActionError(message);
      showToast({ message, tone: "danger" });
      try {
        // Await fresh run status (especially on 409 CONFLICT) before onSettled
        // releases the per-row button lock.
        await invalidateRoutineQueries(
          queryClient,
          tenantId,
          routine.room_id,
          routine.id,
        );
      } catch {
        // Error banner is already shown; let onSettled release the lock cleanly.
      }
    },
    onSettled: (_data, _error, runId) => {
      if (cancelingIdsRef.current.delete(runId)) {
        setCancelingIds((current) => {
          if (!current.has(runId)) return current;
          const next = new Set(current);
          next.delete(runId);
          return next;
        });
      }
    },
    onSuccess: async ({ run, status }) => {
      setActionError(null);
      if (run?.id) {
        queryClient.setQueryData<InfiniteData<TeamHubRoutineRunPage>>(
          queryKey,
          (current) => {
            if (!current) return current;
            return {
              ...current,
              pages: current.pages.map((page) => ({
                ...page,
                items: (Array.isArray(page.items) ? page.items : []).map(
                  (entry) =>
                    entry.id === run.id
                      ? mergeRoutineRunUpdate(entry, run)
                      : entry,
                ),
              })),
            };
          },
        );
      }
      showToast({
        message:
          status === 202
            ? t(m.cancelRunAcceptedToast)
            : t(m.cancelRunSucceededToast),
        tone: "neutral",
      });
      await invalidateRoutineQueries(
        queryClient,
        tenantId,
        routine.room_id,
        routine.id,
      );
    },
  });

  function handleCancelRun(run: TeamHubRoutineRun) {
    if (
      roomArchived ||
      run.status !== "running" ||
      Boolean(run.cancellation_requested_at)
    ) {
      return;
    }
    if (cancelingIdsRef.current.has(run.id)) return;
    cancelingIdsRef.current.add(run.id);
    setCancelingIds((current) => {
      const next = new Set(current);
      next.add(run.id);
      return next;
    });
    setActionError(null);
    cancelRunMutation.mutate(run.id);
  }

  const displayName = routineDisplayName(routine, t(hm.untitledAutomation));

  return (
    <ModalDialog
      closeOnBackdrop
      description={t(m.drawerSubtitle, { name: displayName })}
      headerActions={
        <Button
          aria-label={t(m.refresh)}
          disabled={runsQuery.isFetching}
          onClick={() => void runsQuery.refetch()}
          size="compactIcon"
          title={t(m.refresh)}
          tone="ghost"
          type="button"
        >
          <Icon
            className={cn(runsQuery.isFetching && "motion-safe:animate-spin")}
            icon={RefreshIcon}
            size={14}
          />
        </Button>
      }
      onClose={onClose}
      size="lg"
      title={t(m.drawerTitle)}
    >
      <div
        className="flex flex-col gap-3 px-5 py-4"
        data-testid={`routine-runs-drawer-${routine.id}`}
      >
        {routine.last_quiet_run_at ? (
          <p
            className="rounded-lg border border-border bg-app-surface-soft px-3 py-2 text-xs tabular-nums text-muted-foreground"
            data-testid="routine-runs-last-quiet-banner"
          >
            {t(m.lastQuietRunBanner, {
              when: formatTabularDateTime(routine.last_quiet_run_at, locale),
            })}
          </p>
        ) : null}

        {actionError ? (
          <p
            className="rounded-lg border border-destructive/30 bg-(--app-status-danger-surface) px-3 py-2 text-xs text-destructive"
            role="alert"
          >
            {actionError}
          </p>
        ) : null}

        {runsQuery.isPending ? (
          <div
            aria-busy="true"
            aria-label={t(m.loading)}
            className="flex flex-col gap-2"
            role="status"
          >
            <Skeleton className="h-16 w-full rounded-lg" />
            <Skeleton className="h-16 w-full rounded-lg" />
            <Skeleton className="h-16 w-full rounded-lg" />
          </div>
        ) : runsQuery.isError ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-(--app-status-danger-surface) px-3 py-3 text-xs text-destructive"
            role="alert"
          >
            <span>
              {runsQuery.error instanceof Error && runsQuery.error.message
                ? runsQuery.error.message
                : t(m.loadFailed)}
            </span>
            <Button
              onClick={() => void runsQuery.refetch()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : runs.length === 0 ? (
          <div
            className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-app-surface-soft/50 px-6 py-10 text-center"
            data-testid="routine-runs-empty"
          >
            <span className="flex size-9 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground">
              <Icon icon={Clock01Icon} size={16} />
            </span>
            <h3 className="text-sm font-medium text-foreground">
              {t(m.emptyTitle)}
            </h3>
            <p className="max-w-sm text-xs leading-5 text-muted-foreground">
              {t(m.emptyBody)}
            </p>
          </div>
        ) : (
          <>
            <ul className="flex flex-col gap-2" data-testid="routine-runs-list">
              {runs.map((run) => {
                const statusInfo = runStatusPresentation(run);
                const triggerMsg = Object.hasOwn(
                  TRIGGER_LABELS,
                  run.trigger_kind,
                )
                  ? TRIGGER_LABELS[run.trigger_kind]
                  : m.triggerUnknown;
                const duration = formatDuration(
                  run.started_at,
                  run.finished_at,
                  nowMs,
                  t,
                );
                const isRunning = run.status === "running";
                const cancelRequested = Boolean(run.cancellation_requested_at);
                const cancelingThis = cancelingIds.has(run.id);
                const guardrailSummary = formatGuardrailSummary(run, locale, t);
                const displaySummary = guardrailSummary ?? run.summary;

                return (
                  <li
                    className="rounded-xl border border-border bg-card px-3.5 py-3 text-xs"
                    data-testid={`routine-run-row-${run.id}`}
                    key={run.id}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <StatusPill tone={statusInfo.tone}>
                          {t(statusInfo.label)}
                        </StatusPill>
                        <span className="rounded-md border border-border bg-app-surface-soft px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                          {t(triggerMsg)}
                        </span>
                        {(run.folded_event_count ?? 0) > 0 ? (
                          <span data-testid={`routine-run-folded-${run.id}`}>
                            <StatusPill tone="info">
                              {t(m.foldedEventsBadge, {
                                count: run.folded_event_count ?? 0,
                              })}
                            </StatusPill>
                          </span>
                        ) : null}
                        {run.external_delivery_status ? (
                          <span
                            data-testid={`routine-run-external-delivery-${run.id}`}
                          >
                            <StatusPill
                              tone={
                                externalDeliveryPresentation(
                                  run.external_delivery_status,
                                ).tone
                              }
                            >
                              {t(
                                externalDeliveryPresentation(
                                  run.external_delivery_status,
                                ).label,
                              )}
                            </StatusPill>
                          </span>
                        ) : null}
                        <time
                          className="tabular-nums text-[11px] text-muted-foreground"
                          dateTime={run.started_at}
                        >
                          {formatTabularDateTime(run.started_at, locale)}
                        </time>
                        {duration ? (
                          <span className="tabular-nums text-[11px] text-muted-foreground">
                            ·{" "}
                            {isRunning
                              ? t(m.inProgressDuration, { elapsed: duration })
                              : duration}
                          </span>
                        ) : null}
                      </div>

                      {isRunning && !roomArchived ? (
                        cancelRequested ? (
                          <span
                            className="inline-flex items-center rounded-md border border-border bg-app-surface-soft px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
                            data-testid={`routine-run-cancel-requested-${run.id}`}
                          >
                            {t(m.cancellationRequestedBadge)}
                          </span>
                        ) : (
                          <Button
                            data-testid={`routine-run-cancel-${run.id}`}
                            data-voice-risk="never"
                            disabled={cancelingThis}
                            loading={cancelingThis}
                            onClick={() => handleCancelRun(run)}
                            size="compact"
                            tone="danger"
                            type="button"
                          >
                            <Icon icon={StopIcon} size={12} />
                            <span>
                              {cancelingThis
                                ? t(m.cancelingRun)
                                : t(m.cancelRunAction)}
                            </span>
                          </Button>
                        )
                      ) : null}
                    </div>

                    {run.trigger_payload_summary ? (
                      <div className="mt-2 flex flex-col gap-0.5">
                        <span className="text-[11px] font-medium text-muted-foreground">
                          {t(m.triggerPayloadLabel)}
                        </span>
                        <p className="rounded-md border border-border/70 bg-app-surface-soft/70 px-2.5 py-1.5 font-mono text-[11px] leading-4 text-foreground [overflow-wrap:anywhere]">
                          {run.trigger_payload_summary}
                        </p>
                      </div>
                    ) : null}

                    {displaySummary ? (
                      <div className="mt-2 flex flex-col gap-0.5">
                        <span className="text-[11px] font-medium text-muted-foreground">
                          {t(m.summaryLabel)}
                        </span>
                        <p className="whitespace-pre-wrap leading-5 text-foreground [overflow-wrap:anywhere]">
                          {displaySummary}
                        </p>
                      </div>
                    ) : null}

                    {isRunning ? (
                      <p
                        className="mt-2 rounded-md border border-border/70 bg-app-surface-soft/70 px-2.5 py-1.5 text-[11px] leading-4 text-muted-foreground"
                        data-testid={`routine-run-approval-pause-note-${run.id}`}
                      >
                        {t(gm.waitingApprovalNoTimeout)}
                      </p>
                    ) : null}

                    {run.external_delivery_detail ? (
                      <div className="mt-2 flex flex-col gap-0.5">
                        <span className="text-[11px] font-medium text-muted-foreground">
                          {t(m.externalDeliveryDetailLabel)}
                        </span>
                        <p className="whitespace-pre-wrap leading-4 text-muted-foreground [overflow-wrap:anywhere]">
                          {sanitizeDeliveryDetail(run.external_delivery_detail)}
                        </p>
                      </div>
                    ) : null}

                    {run.error_message ||
                    run.status === "failed_missing_source" ? (
                      <div className="mt-2 flex flex-col gap-1.5 rounded-md border border-destructive/30 bg-(--app-status-danger-surface) px-2.5 py-1.5 text-destructive">
                        <span className="text-[11px] font-medium">
                          {t(m.errorLabel)}
                        </span>
                        {run.error_message ? (
                          <p className="whitespace-pre-wrap leading-4 [overflow-wrap:anywhere]">
                            {run.error_message}
                          </p>
                        ) : null}
                        {run.status === "failed_missing_source" ? (
                          <div>
                            <Link
                              className="inline-flex items-center gap-1 rounded-md border border-destructive/30 bg-card px-2 py-0.5 text-[11px] font-medium text-destructive hover:bg-destructive/10"
                              onClick={onClose}
                              to={`/t/${encodeURIComponent(tenantId)}/settings/apps`}
                            >
                              <span>{t(m.reconnectSourceLink)}</span>
                              <Icon icon={ArrowUpRight01Icon} size={11} />
                            </Link>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>

            {runsQuery.hasNextPage ? (
              <div className="flex justify-center pt-1">
                <Button
                  disabled={runsQuery.isFetchingNextPage}
                  loading={runsQuery.isFetchingNextPage}
                  onClick={() => void runsQuery.fetchNextPage()}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {runsQuery.isFetchingNextPage
                    ? t(m.loadingMore)
                    : t(m.loadMore)}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </ModalDialog>
  );
}
