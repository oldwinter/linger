import {
  AlarmClockIcon,
  Cancel01Icon,
  Clock01Icon,
  Edit02Icon,
  PauseIcon,
  PlayIcon,
  Plug01Icon,
  RefreshIcon,
  SparklesIcon,
  StopIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import {
  formatTabularDateTime,
  isListenerRoutine,
  routineDisplayName,
} from "@/features/routines/routines-model";
import { routineRunsMessages as rrm } from "@/features/routines/routine-runs.messages";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { teamHubErrorText } from "@/features/teamhub/teamhub-error-text";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubRoutineRun,
  TeamHubRoutineRunTriggerKind,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale, type Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import { connectedAppDisplayName } from "../../../cards/connected-app-names";
import { MessageMarkdown } from "../../../chat/message-markdown";
import { useInterfaceMode } from "../../../interface-mode/workspace-context";
import {
  invalidateRoutineQueries,
  routineRunsQueryKey,
} from "../../../room-queries";
import { formatCompactFutureTime } from "../../../task-sidebar/agent-task-sidebar/agent-task-sidebar-model";
import {
  cadenceLabel,
  formatEventRuleChip,
  isEditableRoutine,
  isScheduled,
  routineEventRules,
  waitEventSourceLabel,
} from "../../../task-sidebar/routine-cadence";
import { RoutineDialog } from "../../../task-sidebar/routine-dialog";
import { routinesMessages as rm } from "../../../task-sidebar/routines.messages";
import { roomDisplayName } from "../../action-center-room-avatar";
import { actionCenterMessages as m } from "../../action-center.messages";
import {
  dismissLookAroundSuggestion,
  promoteLookAroundSuggestion,
  sidebarMessages as tm,
} from "../../live-center-ui";
import {
  ActivityPopoverComposer,
  type ActivityPopoverComposerSubmitPayload,
} from "../activity-popover-composer";
import {
  beginActivityPopoverSubmit,
  buildActivityPopoverRequestFingerprint,
  clearActivityPopoverDraft,
  clearActivityPopoverDraftIfUnchanged,
  clearPendingSuggestionNoteRetry,
  deletePromotedSuggestionWorkItem,
  endActivityPopoverSubmit,
  getActivityPopoverDraft,
  getPromotedSuggestionWorkItem,
  resetActivityPopoverDraftsForTest,
  resolveActivityPopoverIdempotencyKey,
  setPendingSuggestionNoteRetry,
  setPromotedSuggestionWorkItem,
  useActivityPopoverDraft,
} from "../activity-popover-drafts";
import type { PopoverSuggestionTarget } from "../activity-popover-types";
import { activityPopoverMessages as pm } from "../activity-popover.messages";
import {
  buildPopoverRoomReplyPayload,
  sendPopoverRoomMessage,
} from "../use-popover-room-messages";

const RECENT_RUNS_LIMIT = 8;
const MAX_RUNNING_RUN_POLLS = 20;
// CompleteQuietRoutineRunsForLocalRun persists this exact fallback only
// when neither the caller nor the stored run supplied a summary.
const DEFAULT_QUIET_SUMMARY = "quiet run: no changes or owner action needed";

function useMountedSimpleErrorToast(isSimpleMode: boolean, t: Translate) {
  const simpleRef = useRef(isSimpleMode);
  const mountedRef = useRef(true);
  useLayoutEffect(() => {
    simpleRef.current = isSimpleMode;
  }, [isSimpleMode]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const showError = (cause: unknown, fallback: string) =>
    showToast({
      message:
        !mountedRef.current || simpleRef.current
          ? fallback
          : cause instanceof TeamHubError
            ? formatSafeUiError(cause, teamHubErrorText(cause, t))
            : formatSafeUiError(cause, fallback),
      tone: "danger",
    });
  return { mountedRef, showError };
}

function runWithLock(lockRef: { current: boolean }, action: () => void) {
  if (lockRef.current) return;
  lockRef.current = true;
  try {
    action();
  } catch (cause) {
    lockRef.current = false;
    throw cause;
  }
}

export function resetPromotedSuggestionsForTest(): void {
  resetActivityPopoverDraftsForTest();
}

const TRIGGER_LABELS: Record<TeamHubRoutineRunTriggerKind, Message<string>> = {
  app_listener: rrm.triggerAppListener,
  event_listener: rrm.triggerEventListener,
  manual: rrm.triggerManual,
  once_wait: rrm.triggerOnceWait,
  scheduled: rrm.triggerScheduled,
  watch_pr: rrm.triggerWatchPr,
  webhook: rrm.triggerWebhook,
};

const RUN_STATUS_INFO: Record<
  string,
  {
    label: Message<string>;
    tone: "danger" | "info" | "neutral" | "success" | "warning";
  }
> = {
  running: { label: rrm.statusRunning, tone: "info" },
  succeeded: { label: rrm.statusSucceeded, tone: "success" },
  failed: { label: rrm.statusFailed, tone: "danger" },
  failed_missing_source: {
    label: rrm.statusFailedMissingSource,
    tone: "danger",
  },
  skipped_precheck: { label: rrm.statusSkippedPrecheck, tone: "warning" },
  skipped_overlap: { label: rrm.statusSkippedOverlap, tone: "warning" },
  skipped_missed_grace: {
    label: rrm.statusSkippedMissedGrace,
    tone: "warning",
  },
  skipped_quiet: { label: pm.automationRunQuiet, tone: "neutral" },
  canceled: { label: rrm.statusCanceled, tone: "neutral" },
};

function routineRunStatusInfo(run: TeamHubRoutineRun) {
  if (run.status === "running" && run.cancellation_requested_at) {
    return { label: rrm.statusCanceling, tone: "warning" as const };
  }
  return Object.hasOwn(RUN_STATUS_INFO, run.status)
    ? RUN_STATUS_INFO[run.status]!
    : { label: rrm.statusUnknown, tone: "neutral" as const };
}

export interface RoutinePopoverViewProps {
  readonly dictationRoomId?: string;
  readonly itemKey: string;
  readonly nowMs: number;
  readonly room?: TeamHubRoomListItem;
  readonly routine: TeamHubRoutine;
  readonly tenantId: string;
}

export function RoutinePopoverView({
  dictationRoomId,
  itemKey,
  nowMs,
  room,
  routine,
  tenantId,
}: RoutinePopoverViewProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const interfaceMode = useInterfaceMode();
  const isSimpleMode = Boolean(interfaceMode?.simple);
  const { mountedRef, showError: showErrorToast } = useMountedSimpleErrorToast(
    isSimpleMode,
    t,
  );
  const [editOpen, setEditOpen] = useState(false);
  const [cancelingRunId, setCancelingRunId] = useState<string | null>(null);
  const toggleInFlightRef = useRef(false);
  const runNowInFlightRef = useRef(false);
  const cancelingRunIdsRef = useRef(new Set<string>());
  const pollCountRef = useRef(0);

  const scheduled = isScheduled(routine);
  const listener = isListenerRoutine(routine);
  const editable = scheduled && isEditableRoutine(routine);
  const roomName = room ? roomDisplayName(room) : "";

  const runsQuery = useQuery({
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/routines/{routineId}/runs", {
          params: {
            path: { routineId: routine.id },
            query: { limit: RECENT_RUNS_LIMIT },
          },
        }),
      ),
    queryKey: [
      ...routineRunsQueryKey(tenantId, routine.id),
      "popover",
      RECENT_RUNS_LIMIT,
    ],
    retry: false,
    staleTime: 3_000,
  });

  const runs: TeamHubRoutineRun[] = Array.isArray(runsQuery.data?.items)
    ? runsQuery.data.items.filter((entry): entry is TeamHubRoutineRun =>
        Boolean(entry?.id),
      )
    : [];
  const hasRunningRun = runs.some((run) => run.status === "running");

  const refetchRuns = useEffectEvent(() => runsQuery.refetch());

  useEffect(() => {
    pollCountRef.current = 0;
  }, [routine.id]);

  useEffect(() => {
    if (!hasRunningRun) {
      pollCountRef.current = 0;
      return;
    }
    const timer = window.setInterval(() => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      if (pollCountRef.current >= MAX_RUNNING_RUN_POLLS) {
        window.clearInterval(timer);
        return;
      }
      pollCountRef.current += 1;
      void refetchRuns();
      if (pollCountRef.current >= MAX_RUNNING_RUN_POLLS) {
        window.clearInterval(timer);
      }
    }, 3_500);
    return () => window.clearInterval(timer);
  }, [hasRunningRun, routine.id]);

  const toggleMutation = useMutation({
    mutationFn: () =>
      teamHubData(
        client.api.PATCH("/v0/routines/{routineId}", {
          body: {
            enabled: !routine.enabled,
            expected_revision: routine.revision,
          },
          params: { path: { routineId: routine.id } },
        }),
      ),
    onError: (cause) => showErrorToast(cause, t(rm.updateFailed)),
    onSettled: () => {
      toggleInFlightRef.current = false;
    },
    onSuccess: async () => {
      await invalidateRoutineQueries(
        queryClient,
        tenantId,
        routine.room_id,
        routine.id,
      );
    },
  });

  const runNowMutation = useMutation({
    mutationFn: () =>
      teamHubData(
        client.api.POST("/v0/routines/{routineId}/run", {
          params: { path: { routineId: routine.id } },
        }),
      ),
    onError: (cause) => showErrorToast(cause, t(rm.runFailed)),
    onSettled: () => {
      runNowInFlightRef.current = false;
    },
    onSuccess: async () => {
      showToast({ message: t(pm.automationRunQueued), tone: "neutral" });
      await invalidateRoutineQueries(
        queryClient,
        tenantId,
        routine.room_id,
        routine.id,
      );
      void runsQuery.refetch();
    },
  });

  async function handleCancelRun(runId: string) {
    if (cancelingRunId || cancelingRunIdsRef.current.has(runId)) return;
    cancelingRunIdsRef.current.add(runId);
    setCancelingRunId(runId);
    try {
      await teamHubData(
        client.api.POST("/v0/routines/{routineId}/runs/{runId}/cancel", {
          params: { path: { routineId: routine.id, runId } },
        }),
      );
      showToast({ message: t(rrm.cancelRunAcceptedToast), tone: "neutral" });
      await Promise.all([
        runsQuery.refetch(),
        invalidateRoutineQueries(
          queryClient,
          tenantId,
          routine.room_id,
          routine.id,
        ),
      ]);
    } catch (cause) {
      showErrorToast(cause, t(rrm.cancelRunFailed));
    } finally {
      cancelingRunIdsRef.current.delete(runId);
      if (mountedRef.current) setCancelingRunId(null);
    }
  }

  async function handleRoomReply(
    payload: ActivityPopoverComposerSubmitPayload,
  ) {
    if (!routine.room_id) return;
    const { body, mentions } = buildPopoverRoomReplyPayload({
      body: payload.body,
      preferredAgent: room?.direct_peer,
      room,
    });
    const idempotencyKey = payload.resolveIdempotencyKey({
      attachmentIds: payload.attachments.map((att) => att.clientId),
      body,
      kind: "room_message",
      mentionIds: mentions.map((mention) => mention.id),
      targetId: routine.room_id,
    });
    await sendPopoverRoomMessage({
      attachments: payload.attachments,
      body,
      client,
      idempotencyKey,
      mentions,
      queryClient,
      roomId: routine.room_id,
      tenantId,
    });
    showToast({ message: t(pm.replySentToast), tone: "neutral" });
  }

  const title = routineDisplayName(routine, t(m.untitledAutomation));
  const triggerSummary = (() => {
    if (listener) {
      const appName = connectedAppDisplayName(routine.listener?.app);
      return appName
        ? `${appName} · ${t(tm.routineListenerWatching)}`
        : t(tm.routineListenerWatching);
    }
    if (scheduled) {
      const cadenceKind = routine.cadence?.kind;
      if (cadenceKind === "event_listener") {
        const firstRule = routineEventRules(routine.cadence)[0];
        return firstRule
          ? formatEventRuleChip(firstRule)
          : t(tm.routineListenerWatching);
      }
      if (cadenceKind === "once_wait" && routine.cadence?.wait_event_source) {
        return waitEventSourceLabel(routine.cadence.wait_event_source, t);
      }
      return cadenceLabel(routine.cadence, t);
    }
    return t(pm.automationKindSchedule);
  })();

  const nextRunLabel =
    routine.enabled &&
    typeof routine.next_run_at === "string" &&
    routine.next_run_at
      ? formatCompactFutureTime(routine.next_run_at, nowMs, locale)
      : null;

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="activity-popover-routine-view"
    >
      <div className="workspace-scrollbar flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <button
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                routine.enabled
                  ? "border-app-success/35 bg-(--app-status-success-surface) text-(--app-status-success-text)"
                  : "border-border bg-app-surface-soft text-muted-foreground hover:text-foreground",
              )}
              data-testid="activity-popover-routine-toggle"
              disabled={toggleMutation.isPending}
              onClick={() =>
                runWithLock(toggleInFlightRef, () => toggleMutation.mutate())
              }
              type="button"
            >
              <Icon icon={routine.enabled ? PauseIcon : PlayIcon} size={11} />
              <span>
                {routine.enabled
                  ? t(pm.automationActive)
                  : t(pm.automationPaused)}
              </span>
            </button>

            <StatusPill tone="neutral">
              {listener
                ? t(pm.automationKindListener)
                : t(pm.automationKindSchedule)}
            </StatusPill>

            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              {scheduled && routine.enabled ? (
                <button
                  className="inline-flex h-7 items-center gap-1 rounded-lg bg-foreground px-2.5 text-xs font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
                  data-testid="activity-popover-routine-run-now"
                  disabled={runNowMutation.isPending}
                  onClick={() =>
                    runWithLock(runNowInFlightRef, () =>
                      runNowMutation.mutate(),
                    )
                  }
                  type="button"
                >
                  <Icon icon={PlayIcon} size={11} />
                  <span>{t(pm.automationRunNow)}</span>
                </button>
              ) : null}

              {editable ? (
                <button
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                  data-testid="activity-popover-routine-edit"
                  onClick={() => setEditOpen(true)}
                  type="button"
                >
                  <Icon icon={Edit02Icon} size={12} />
                  <span>{t(pm.automationEditRule)}</span>
                </button>
              ) : null}
            </div>
          </div>

          <h3 className="text-[16px] leading-6 font-semibold tracking-[-0.01em] text-foreground [overflow-wrap:anywhere]">
            {title}
          </h3>

          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/80 bg-app-surface-soft/55 px-3 py-2 text-xs text-muted-foreground">
            <Icon
              className="shrink-0"
              icon={
                listener
                  ? Plug01Icon
                  : scheduled && routine.cadence?.kind === "once_wait"
                    ? AlarmClockIcon
                    : Clock01Icon
              }
              size={14}
            />
            <span className="font-medium text-foreground">
              {triggerSummary}
            </span>
            {nextRunLabel ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">{nextRunLabel}</span>
              </>
            ) : null}
          </div>
        </div>

        {routine.instruction?.trim() ? (
          <section className="flex flex-col gap-1.5">
            <h4 className="text-xs font-medium text-muted-foreground">
              {t(pm.automationRuleLabel)}
            </h4>
            <div className="rounded-xl border border-border/75 bg-card/85 px-3.5 py-2.5 text-[13px] leading-5 text-foreground">
              <MessageMarkdown
                authorKind="agent"
                body={routine.instruction.trim()}
                readOnlyReferences
              />
            </div>
          </section>
        ) : null}

        {/* Embedded recent runs history */}
        <section
          aria-label={t(pm.automationRecentRuns)}
          className="flex flex-col gap-2"
        >
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-medium text-muted-foreground">
              {t(pm.automationRecentRuns)}
            </h4>
            <button
              aria-label={t(rrm.refresh)}
              className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
              disabled={runsQuery.isFetching}
              onClick={() => void runsQuery.refetch()}
              type="button"
            >
              <Icon
                className={cn(
                  runsQuery.isFetching && "motion-safe:animate-spin",
                )}
                icon={RefreshIcon}
                size={12}
              />
            </button>
          </div>

          {runsQuery.isPending ? (
            <p className="text-xs text-muted-foreground" role="status">
              {t(commonMessages.loading)}
            </p>
          ) : runsQuery.isError ? (
            <p className="text-xs text-destructive" role="alert">
              {t(rrm.loadFailed)}
            </p>
          ) : runs.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border/80 px-3.5 py-4 text-center text-xs text-muted-foreground">
              {t(rrm.emptyTitle)}
            </p>
          ) : null}
          {runs.length > 0 ? (
            <ul
              className="flex flex-col gap-2"
              data-testid="activity-popover-routine-runs"
            >
              {runs.map((run) => {
                const statusInfo = routineRunStatusInfo(run);
                const summary =
                  run.status === "skipped_quiet" &&
                  run.summary === DEFAULT_QUIET_SUMMARY
                    ? t(pm.automationRunQuietSummary)
                    : run.summary;
                const triggerMsg = Object.hasOwn(
                  TRIGGER_LABELS,
                  run.trigger_kind,
                )
                  ? TRIGGER_LABELS[run.trigger_kind]
                  : rrm.triggerUnknown;
                const isRunning = run.status === "running";
                return (
                  <li
                    className="rounded-xl border border-border/80 bg-card/90 px-3 py-2.5 text-xs"
                    data-testid={`activity-popover-routine-run-${run.id}`}
                    key={run.id}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <StatusPill tone={statusInfo.tone}>
                          {t(statusInfo.label)}
                        </StatusPill>
                        <span className="rounded border border-border/80 bg-app-surface-soft px-1.5 py-0.5 text-[11px] text-muted-foreground">
                          {t(triggerMsg)}
                        </span>
                        <time
                          className="text-[11px] tabular-nums text-muted-foreground"
                          dateTime={run.started_at}
                        >
                          {formatTabularDateTime(run.started_at, locale)}
                        </time>
                      </div>
                      {isRunning && !run.cancellation_requested_at ? (
                        <button
                          className="inline-flex h-6 items-center gap-1 rounded-md border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-2 text-[11px] font-medium text-(--app-status-danger-text) disabled:opacity-50"
                          disabled={cancelingRunId === run.id}
                          onClick={() => void handleCancelRun(run.id)}
                          type="button"
                        >
                          <Icon icon={StopIcon} size={10} />
                          <span>{t(pm.cancelRun)}</span>
                        </button>
                      ) : null}
                    </div>
                    {summary ? (
                      <p className="mt-1.5 whitespace-pre-wrap leading-5 text-foreground [overflow-wrap:anywhere]">
                        {summary}
                      </p>
                    ) : null}
                    {run.error_message ? (
                      <p
                        className="mt-1.5 rounded-md border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-2.5 py-1.5 leading-4 text-(--app-status-danger-text) [overflow-wrap:anywhere]"
                        data-testid={`activity-popover-routine-run-error-${run.id}`}
                      >
                        {isSimpleMode
                          ? t(pm.automationRunErrorSimple)
                          : formatSafeUiError(
                              { message: run.error_message },
                              t(pm.automationRunErrorSimple),
                            )}
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </section>
      </div>

      {routine.room_id ? (
        <ActivityPopoverComposer
          attachmentRoomId={routine.room_id}
          canSendToRoom
          dictationRoomId={dictationRoomId ?? routine.room_id}
          helperHint={t(pm.composerReplyToChatHint, {
            target: roomName || t(pm.assistantFallback),
          })}
          itemKey={itemKey}
          onSubmit={handleRoomReply}
          placeholder={t(pm.composerPlaceholderChat)}
          targetRoomId={routine.room_id}
          tenantId={tenantId}
        />
      ) : null}

      {editOpen && scheduled ? (
        <RoutineDialog
          agentScoped={room?.kind === "direct"}
          client={client}
          key={`${routine.room_id}:${routine.id}`}
          mentionActorId={
            room?.direct_peer?.kind === "agent"
              ? room.direct_peer.id
              : undefined
          }
          mentionOptions={[]}
          onClose={() => setEditOpen(false)}
          onSaved={async () => {
            await invalidateRoutineQueries(
              queryClient,
              tenantId,
              routine.room_id,
              routine.id,
            );
            setEditOpen(false);
          }}
          roomId={routine.room_id}
          routine={routine}
          tenantId={tenantId}
        />
      ) : null}
    </div>
  );
}

export interface SuggestionPopoverViewProps {
  readonly dictationRoomId?: string;
  readonly itemKey: string;
  readonly onClose: () => void;
  readonly onPromoted: (workItemId: string) => void;
  readonly suggestion: PopoverSuggestionTarget;
  readonly tenantId: string;
}

export function SuggestionPopoverView({
  dictationRoomId,
  itemKey,
  onClose,
  onPromoted,
  suggestion,
  tenantId,
}: SuggestionPopoverViewProps) {
  const { t } = useTranslation();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const interfaceMode = useInterfaceMode();
  const isSimpleMode = Boolean(interfaceMode?.simple);
  const { mountedRef, showError } = useMountedSimpleErrorToast(isSimpleMode, t);
  const { submitting } = useActivityPopoverDraft(itemKey);
  const [dismissing, setDismissing] = useState(false);
  const [promotedWorkItemId, setPromotedWorkItemId] = useState<string | null>(
    () => getPromotedSuggestionWorkItem(itemKey) ?? null,
  );
  const [noteRetryHint, setNoteRetryHint] = useState<string | null>(null);
  const dismissInFlightRef = useRef(false);
  const showSuggestionError = (cause: unknown) =>
    showError(cause, t(m.upNextActionFailed));

  useEffect(() => {
    setPromotedWorkItemId(getPromotedSuggestionWorkItem(itemKey) ?? null);
    setNoteRetryHint(null);
  }, [itemKey]);

  const busy = submitting || dismissing;

  // Unified promotion + optional comment path shared by both the top "Start"
  // button and the bottom composer. Reuses a stable idempotencyKey bound to
  // the normalized note payload; if promotion succeeds while the follow-up
  // comment fails, records an independent pending-note retry entry on
  // `createdId` without touching or overwriting the Work Item's main composer
  // draft or Note only mode.
  async function executeStartOrRetryNote(
    extraInstruction: string | undefined,
    commentIdempotencyKey: string,
  ) {
    if (!suggestion.canManage) return;
    if (mountedRef.current) {
      setNoteRetryHint(null);
    }

    let createdId =
      promotedWorkItemId ?? getPromotedSuggestionWorkItem(itemKey) ?? null;

    if (!createdId) {
      const result = await promoteLookAroundSuggestion(client, {
        agentId: suggestion.agentActorId,
        suggestionId: suggestion.id,
        tenantId,
      });
      createdId = result?.work_item_id ?? null;
      if (createdId) {
        setPromotedSuggestionWorkItem(itemKey, createdId);
        if (mountedRef.current) {
          setPromotedWorkItemId(createdId);
        }
      }
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: [
            "agent-look-around-suggestions",
            tenantId,
            suggestion.agentActorId,
          ],
        }),
        queryClient.invalidateQueries({
          queryKey: ["teamhub", tenantId, "work-items"],
        }),
      ]);
    }

    const trimmed = extraInstruction?.trim();
    if (createdId && trimmed) {
      try {
        await teamHubData(
          client.api.POST("/v0/work-items/{workItemId}/comments", {
            body: {
              body: trimmed,
              segments: [{ content: trimmed, type: "text" }],
            },
            params: {
              header: { "Idempotency-Key": commentIdempotencyKey },
              path: { workItemId: createdId },
            },
          }),
        );
      } catch (cause) {
        // Store the failed note in a dedicated per-Work-Item retry record so
        // late failures NEVER overwrite the user's Work Item composer draft or
        // force Note only mode.
        setPendingSuggestionNoteRetry({
          body: trimmed,
          idempotencyKey: commentIdempotencyKey,
          sourceSuggestionKey: itemKey,
          workItemId: createdId,
        });
        clearActivityPopoverDraft(itemKey);
        if (mountedRef.current) {
          setNoteRetryHint(t(pm.suggestionNoteRetryHint));
          onPromoted(createdId);
        }
        throw cause;
      }
    }

    deletePromotedSuggestionWorkItem(itemKey);
    if (createdId) {
      clearPendingSuggestionNoteRetry(createdId);
    }
    if (mountedRef.current) {
      setPromotedWorkItemId(null);
    }
    showToast({ message: t(pm.suggestionPromoted), tone: "neutral" });
    if (!mountedRef.current) return;
    if (createdId) {
      onPromoted(createdId);
    } else {
      onClose();
    }
  }

  async function handleTopStartClick() {
    if (!suggestion.canManage || busy) return;
    if (!beginActivityPopoverSubmit(itemKey)) return;
    const currentDraft = getActivityPopoverDraft(itemKey);
    const fingerprint = buildActivityPopoverRequestFingerprint({
      body: currentDraft.text,
      kind: "suggestion_comment",
      targetId: suggestion.id,
    });
    const stableKey = resolveActivityPopoverIdempotencyKey(
      itemKey,
      fingerprint,
    );
    try {
      await executeStartOrRetryNote(currentDraft.text, stableKey);
      clearActivityPopoverDraftIfUnchanged(itemKey, currentDraft.version);
    } catch (cause) {
      const migratedId = getPromotedSuggestionWorkItem(itemKey);
      if (migratedId && currentDraft.text.trim()) {
        clearActivityPopoverDraft(itemKey);
      }
      showSuggestionError(cause);
    } finally {
      endActivityPopoverSubmit(itemKey);
    }
  }

  async function handleDismiss() {
    if (!suggestion.canManage || busy || dismissInFlightRef.current) return;
    dismissInFlightRef.current = true;
    setDismissing(true);
    try {
      await dismissLookAroundSuggestion(client, {
        agentId: suggestion.agentActorId,
        suggestionId: suggestion.id,
        tenantId,
      });
      deletePromotedSuggestionWorkItem(itemKey);
      await queryClient.invalidateQueries({
        queryKey: [
          "agent-look-around-suggestions",
          tenantId,
          suggestion.agentActorId,
        ],
      });
      showToast({ message: t(pm.suggestionDismissed), tone: "neutral" });
      if (mountedRef.current) {
        onClose();
      }
    } catch (cause) {
      showSuggestionError(cause);
    } finally {
      dismissInFlightRef.current = false;
      if (mountedRef.current) setDismissing(false);
    }
  }

  const startActionLabel = promotedWorkItemId
    ? t(pm.suggestionRetryNoteButton)
    : t(pm.suggestionStart);

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="activity-popover-suggestion-view"
    >
      <div className="workspace-scrollbar flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <StatusPill tone="info">
              <span className="inline-flex items-center gap-1">
                <Icon icon={SparklesIcon} size={11} />
                <span>{t(pm.suggestionBadge)}</span>
              </span>
            </StatusPill>

            {suggestion.canManage ? (
              <div className="flex items-center gap-1.5">
                <button
                  className="inline-flex h-7 items-center gap-1 rounded-lg bg-foreground px-2.5 text-xs font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
                  data-testid="activity-popover-suggestion-start"
                  disabled={busy}
                  onClick={() => void handleTopStartClick()}
                  type="button"
                >
                  <Icon icon={PlayIcon} size={11} />
                  <span>
                    {submitting ? t(pm.suggestionStarting) : startActionLabel}
                  </span>
                </button>
                {!promotedWorkItemId ? (
                  <button
                    className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
                    data-testid="activity-popover-suggestion-dismiss"
                    data-voice-close="true"
                    disabled={busy}
                    onClick={() => void handleDismiss()}
                    type="button"
                  >
                    <Icon icon={Cancel01Icon} size={12} />
                    <span>{t(pm.dismissAction)}</span>
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          <h3 className="text-[16px] leading-6 font-semibold tracking-[-0.01em] text-foreground [overflow-wrap:anywhere]">
            {suggestion.title}
          </h3>

          {noteRetryHint ? (
            <p
              className="rounded-lg border border-app-warning/40 bg-(--app-status-warning-surface) px-3 py-2 text-xs text-(--app-status-warning-text)"
              data-testid="activity-popover-suggestion-retry-hint"
              role="alert"
            >
              {noteRetryHint}
            </p>
          ) : null}
        </div>

        {suggestion.summary ? (
          <div className="rounded-xl border border-border/75 bg-card/85 px-3.5 py-3 text-[13px] leading-5 text-foreground">
            <MessageMarkdown
              authorKind="agent"
              body={suggestion.summary}
              readOnlyReferences
            />
          </div>
        ) : null}

        {!suggestion.canManage ? (
          <p className="rounded-lg border border-border/75 bg-app-surface-soft/60 px-3 py-2 text-xs text-muted-foreground">
            {t(pm.suggestionReadOnlyHint)}
          </p>
        ) : null}
      </div>

      {suggestion.canManage ? (
        <ActivityPopoverComposer
          canSendToRoom={false}
          dictationRoomId={dictationRoomId}
          disabled={dismissing}
          itemKey={itemKey}
          lockDraftTarget={false}
          onSubmit={async (payload) => {
            const commentKey = payload.resolveIdempotencyKey({
              body: payload.body,
              kind: "suggestion_comment",
              targetId: suggestion.id,
            });
            await executeStartOrRetryNote(payload.body, commentKey);
          }}
          placeholder={t(pm.composerPlaceholderSuggestion)}
          submitLabel={startActionLabel}
          tenantId={tenantId}
        />
      ) : null}
    </div>
  );
}
