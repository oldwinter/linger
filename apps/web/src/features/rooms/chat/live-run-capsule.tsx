import {
  Alert02Icon,
  Cancel01Icon,
  Clock01Icon,
  CommandLineIcon,
  SentIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useId, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { useInterfaceMode } from "../interface-mode/workspace-context";
import { roomRunStatusesQueryOptions } from "../room-queries";
import {
  projectRuntimeChatPresentation,
  type RuntimeActivityPresentation,
} from "../runtime-status/runtime-presentation-events";
import { roomRuntimePresentationEventsQueryOptions } from "../runtime-status/runtime-presentation-events-query";
import { runtimeStatusMessages } from "../runtime-status/runtime-status.messages";
import {
  parseRecoveryRetryInfo,
  type ParsedModelRetryInfo,
} from "../runtime-status/runtime-tool-presentation";
import { RestartResumeDetailsCallout } from "../runtime-status/restart-resume-pill";
import {
  buildWaitingBackgroundSummary,
  extractWaitingBackgroundTiming,
  useWaitingBackgroundLiveElapsed,
  waitingBackgroundPrimaryLabel,
  waitingBackgroundUnresponsiveLabel,
} from "../runtime-status/waiting-background-presentation";
import { latestPlan, type SteerPlanStep } from "../steer-run";
import { steerRunMessages } from "../steer-run.messages";
import type { MessageComposition } from "./message-composer";
import { liveRunCapsuleMessages as m } from "./live-run-capsule.messages";
import {
  deriveCalmRunProgress,
  deriveCalmRunTelemetry,
  resolveLiveRunDisplayMode,
  type LiveRunDisplayMode,
} from "./live-run-lingerx/live-run-calm-model";
import {
  LiveRunCalmProgressStrip,
  LiveRunCalmTechnicalDetailsRow,
  LiveRunCalmTelemetryLayer,
} from "./live-run-lingerx/live-run-calm-summary";

export interface LiveRunDetailsPanelProps {
  client: TeamHubClient;
  displayMode?: LiveRunDisplayMode;
  /** Optional clock override (unix ms) for deterministic wait-duration tests. */
  now?: number;
  onSendSteer: (composition: MessageComposition) => Promise<void> | void;
  onViewActivity?: (focusActivityId?: string) => void;
  roomId: string;
  roomKind?: "direct" | "room" | "thread";
  run: TeamHubRunStatus;
  /** Surfaces the Activity button inside the panel header on narrow containers. */
  showNarrowActivityAction?: boolean;
  streamedEvents?: readonly TeamHubRuntimePresentationEventRecord[];
  tenantId: string;
  waitingBackgroundStaleThresholdMs?: number;
}

const EMPTY_EVENTS: readonly TeamHubRuntimePresentationEventRecord[] = [];

/**
 * Lazy-loaded expandable panel rendered inside AgentStreamingStatusDock when
 * the reader expands an active run. Shows the live plan checklist and an inline
 * steering follow-up field without duplicating the status row's own controls.
 */
export function LiveRunDetailsPanel({
  client,
  displayMode,
  now,
  onSendSteer,
  onViewActivity,
  roomId,
  roomKind = "room",
  run,
  showNarrowActivityAction = false,
  streamedEvents = EMPTY_EVENTS,
  tenantId,
  waitingBackgroundStaleThresholdMs,
}: LiveRunDetailsPanelProps) {
  const t = useT();
  const interfaceMode = useInterfaceMode();
  const resolvedDisplayMode = resolveLiveRunDisplayMode(
    displayMode,
    interfaceMode?.simple,
  );
  const technicalDetailsId = useId();
  const [expandedDetailsRunId, setExpandedDetailsRunId] = useState<
    string | null
  >(null);
  const [steerDraft, setSteerDraft] = useState("");
  const [steerPending, setSteerPending] = useState(false);
  const [steerSentFor, setSteerSentFor] = useState<string | null>(null);
  const [steerError, setSteerError] = useState<string | null>(null);

  useEffect(() => {
    if (!steerSentFor) return;
    const timer = window.setTimeout(() => setSteerSentFor(null), 3_000);
    return () => window.clearTimeout(timer);
  }, [steerSentFor]);

  const runStatusesCollection = useQuery({
    ...roomRunStatusesQueryOptions(client, tenantId, roomId),
    enabled: false,
  });
  const hasLiveStream =
    (runStatusesCollection.data?.livePublishers ?? 0) > 0 ||
    streamedEvents.length > 0;

  const queriedEvents = useQuery({
    ...roomRuntimePresentationEventsQueryOptions(
      client,
      tenantId,
      roomId,
      run.id,
    ),
    enabled: typeof client.api?.GET === "function",
    refetchInterval: run.status === "active" && !hasLiveStream ? 2_000 : false,
    refetchIntervalInBackground: false,
    staleTime: 2_000,
  });

  const eventRecords = useMemo(() => {
    const queried = queriedEvents.data?.items ?? EMPTY_EVENTS;
    return queried.length >= streamedEvents.length ? queried : streamedEvents;
  }, [queriedEvents.data?.items, streamedEvents]);

  const steps = useMemo(() => latestPlan(eventRecords), [eventRecords]);
  const presentation = useMemo(
    () =>
      eventRecords.length > 0
        ? projectRuntimeChatPresentation(eventRecords)
        : undefined,
    [eventRecords],
  );
  const activeToolTitle = resolveActiveToolTitle(presentation);
  const phaseState = useMemo(
    () => resolveRunPhaseState(run, presentation),
    [presentation, run],
  );
  const latestUsage = presentation?.latestUsage;
  const recoveryState = useMemo(
    () => resolveRecoveryState(presentation),
    [presentation],
  );
  const waitingBackgroundSummary = useMemo(() => {
    if (presentation?.currentStatus !== "waiting_background") return undefined;
    return buildWaitingBackgroundSummary(
      collectPresentationActivities(presentation),
      extractWaitingBackgroundTiming(eventRecords),
    );
  }, [eventRecords, presentation]);
  const waitingBackgroundElapsed = useWaitingBackgroundLiveElapsed({
    active: Boolean(waitingBackgroundSummary),
    clockNowOverride: now,
    scopeKey: run.id,
    staleThresholdMs: waitingBackgroundStaleThresholdMs,
    t,
    timing: waitingBackgroundSummary?.timing,
  });
  const progress = useMemo(
    () => deriveCalmRunProgress(steps, activeToolTitle),
    [activeToolTitle, steps],
  );
  const telemetry = useMemo(
    () =>
      deriveCalmRunTelemetry({
        compacting: recoveryState.compacting,
        latestUsage,
        retryInfo: recoveryState.retry,
      }),
    [latestUsage, recoveryState.compacting, recoveryState.retry],
  );
  const showTechnicalDetails =
    resolvedDisplayMode === "simple" &&
    expandedDetailsRunId === run.id &&
    telemetry.hasTechnicalDetails;

  async function handleSteerSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (steerPending) return;
    const trimmed = steerDraft.trim();
    if (!trimmed) return;
    setSteerPending(true);
    setSteerError(null);
    setSteerSentFor(null);
    const agent = run.agent;
    const mentionPrefix = `@${agent.display_name}`;
    const requiresMention = roomKind === "room" || roomKind === "thread";
    const needsMention =
      requiresMention &&
      !trimmed.toLowerCase().includes(mentionPrefix.toLowerCase());
    const body = needsMention ? `${mentionPrefix} ${trimmed}` : trimmed;
    const mentions = requiresMention
      ? [
          {
            display_name: agent.display_name,
            id: agent.id,
            kind: "agent" as const,
            tenant_id: tenantId,
          },
        ]
      : [];
    try {
      await onSendSteer({
        body,
        deliveryMode: "steer",
        files: [],
        mentions,
      });
      setSteerDraft("");
      setSteerSentFor(agent.display_name);
    } catch (cause) {
      setSteerError(
        cause instanceof Error && cause.message.trim()
          ? cause.message
          : t(m.steerFailed),
      );
    } finally {
      setSteerPending(false);
    }
  }

  return (
    <div
      className="mt-1 space-y-2.5 rounded-xl border border-border bg-app-surface-soft/50 px-3 py-2.5"
      data-testid="live-run-details-panel"
    >
      {showNarrowActivityAction && onViewActivity ? (
        <div className="hidden items-center justify-between gap-2 @max-[520px]:flex">
          <span className="truncate text-xs font-medium text-foreground">
            {run.agent.display_name}
          </span>
          <button
            className="shrink-0 rounded-md px-1.5 py-0.5 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
            onClick={() => onViewActivity()}
            title={t(runtimeStatusMessages.openAgentActivity, {
              name: run.agent.display_name,
            })}
            type="button"
          >
            {t(runtimeStatusMessages.activity)}
          </button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <LiveRunPhaseStepper
          activeStage={phaseState.stage}
          showLocalWaitStage={phaseState.showLocalWaitStage}
          toolCount={phaseState.toolCount}
        />
        <LiveRunCalmTelemetryLayer
          displayMode={resolvedDisplayMode}
          latestUsage={latestUsage}
          onToggleTechnicalDetails={() =>
            setExpandedDetailsRunId((current) =>
              current === run.id ? null : run.id,
            )
          }
          showTechnicalDetails={showTechnicalDetails}
          technicalDetailsId={technicalDetailsId}
          telemetry={telemetry}
        />
      </div>

      {showTechnicalDetails ? (
        <LiveRunCalmTechnicalDetailsRow
          id={technicalDetailsId}
          telemetry={telemetry}
        />
      ) : null}

      <RestartResumeDetailsCallout run={run} />

      {waitingBackgroundSummary ? (
        <div
          className={cn(
            "space-y-1.5 rounded-lg border px-2.5 py-2 text-xs",
            waitingBackgroundElapsed.isStale
              ? "border-(--app-status-warning-border)/60 bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
              : "border-border/80 bg-card/70 text-foreground",
          )}
          data-testid="live-run-waiting-background-callout"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
              <Icon
                className="shrink-0"
                icon={
                  waitingBackgroundElapsed.isStale ? Alert02Icon : Clock01Icon
                }
                size={13}
              />
              <span className="min-w-0 truncate">
                {waitingBackgroundElapsed.isStale
                  ? waitingBackgroundUnresponsiveLabel(
                      t,
                      waitingBackgroundSummary,
                      waitingBackgroundElapsed.durationLabel,
                    )
                  : waitingBackgroundPrimaryLabel(t, waitingBackgroundSummary)}
              </span>
            </span>
            {waitingBackgroundElapsed.durationLabel &&
            !waitingBackgroundElapsed.isStale ? (
              <span className="shrink-0 text-[11px] text-app-subtle tabular-nums">
                {t(runtimeStatusMessages.waitingBackgroundWaitedFor, {
                  duration: waitingBackgroundElapsed.durationLabel,
                })}
              </span>
            ) : null}
          </div>
          {waitingBackgroundSummary.openActivities.length > 0 ? (
            <ul className="space-y-1">
              {waitingBackgroundSummary.openActivities.map((activity) => {
                const label = activity.panelLabel ?? activity.dockLabel;
                if (!label) return null;
                const tooltip = activity.fullCommand ?? label;
                return (
                  <li key={activity.activityId}>
                    {onViewActivity ? (
                      <button
                        aria-label={t(
                          runtimeStatusMessages.waitingBackgroundLocateCommand,
                        )}
                        className={cn(
                          "inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left font-mono text-[11px] leading-4 transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus",
                          waitingBackgroundElapsed.isStale
                            ? "bg-card/60 text-(--app-status-warning-text) hover:bg-card"
                            : "bg-muted/70 text-app-ink hover:bg-muted",
                        )}
                        onClick={() => onViewActivity(activity.activityId)}
                        title={tooltip}
                        type="button"
                      >
                        <Icon
                          className="shrink-0"
                          icon={CommandLineIcon}
                          size={12}
                        />
                        <span className="min-w-0 truncate">{label}</span>
                      </button>
                    ) : (
                      <span
                        className="inline-flex max-w-full items-center gap-1.5 font-mono text-[11px] leading-4"
                        title={tooltip}
                      >
                        <Icon
                          className="shrink-0"
                          icon={CommandLineIcon}
                          size={12}
                        />
                        <span className="min-w-0 truncate">{label}</span>
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}

      <LiveRunCalmProgressStrip
        activeStage={phaseState.stage}
        displayMode={resolvedDisplayMode}
        progress={progress}
        toolCount={phaseState.toolCount}
      />

      {steps.length > 0 ? (
        <ol
          aria-label={t(steerRunMessages.runPlan)}
          className="max-h-40 space-y-1 overflow-y-auto pr-0.5"
        >
          {steps.map((step, index) => (
            <li
              className={cn(
                "flex items-start gap-2 rounded-lg px-2 py-1 text-xs",
                step.status === "in_progress"
                  ? "bg-card text-foreground shadow-outline"
                  : "text-muted-foreground",
              )}
              key={`${index}-${step.content}`}
            >
              <StepStatusGlyph status={step.status} />
              <span
                className={cn(
                  "min-w-0 flex-1 leading-4",
                  step.status === "completed" && "line-through opacity-75",
                  step.status === "canceled" && "line-through opacity-60",
                )}
              >
                {step.content}
              </span>
              <span className="shrink-0 text-2xs text-app-subtle">
                {t(stepStatusMessage(step.status))}
              </span>
            </li>
          ))}
        </ol>
      ) : null}

      <form
        className="flex items-center gap-1.5"
        onSubmit={(event) => void handleSteerSubmit(event)}
      >
        <input
          aria-label={t(m.steerLabel, {
            name: run.agent.display_name,
          })}
          className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-card px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          disabled={steerPending}
          onChange={(event) => {
            setSteerDraft(event.target.value);
            if (steerSentFor) setSteerSentFor(null);
            if (steerError) setSteerError(null);
          }}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              (event.nativeEvent.isComposing ||
                event.keyCode === 229 ||
                event.nativeEvent.keyCode === 229)
            ) {
              event.preventDefault();
            }
          }}
          placeholder={t(m.steerPlaceholder, {
            name: run.agent.display_name,
          })}
          type="text"
          value={steerDraft}
        />
        <Button
          data-voice-risk="never"
          disabled={steerPending || steerDraft.trim().length === 0}
          size="compact"
          tone="secondary"
          type="submit"
        >
          <Icon icon={SentIcon} size={14} />
          <span>{t(steerPending ? m.steerSending : m.steerAction)}</span>
        </Button>
      </form>

      {steerSentFor ? (
        <p className="text-xs text-app-muted" role="status">
          {t(m.steerSent, { name: steerSentFor })}
        </p>
      ) : null}
      {steerError ? (
        <p className="text-xs text-app-danger" role="alert">
          {steerError}
        </p>
      ) : null}
    </div>
  );
}

function StepStatusGlyph({ status }: { status: SteerPlanStep["status"] }) {
  if (status === "completed") {
    return (
      <span
        aria-hidden="true"
        className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center text-app-status-success-text"
      >
        <Icon icon={Tick02Icon} size={12} />
      </span>
    );
  }
  if (status === "in_progress") {
    return (
      <span
        aria-hidden="true"
        className="mt-1 size-2 shrink-0 rounded-full bg-app-info ring-2 ring-(--app-info)/25"
      />
    );
  }
  if (status === "canceled") {
    return (
      <span
        aria-hidden="true"
        className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center text-app-subtle"
      >
        <Icon icon={Cancel01Icon} size={12} />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className="mt-1 size-2 shrink-0 rounded-full border border-border-hover"
    />
  );
}

function stepStatusMessage(status: SteerPlanStep["status"]) {
  if (status === "completed") return steerRunMessages.stepCompleted;
  if (status === "in_progress") return steerRunMessages.stepInProgress;
  if (status === "canceled") return steerRunMessages.stepCanceled;
  return steerRunMessages.stepPending;
}

function resolveActiveToolTitle(
  presentation: ReturnType<typeof projectRuntimeChatPresentation> | undefined,
): string | undefined {
  if (!presentation) return undefined;
  for (let index = presentation.items.length - 1; index >= 0; index -= 1) {
    const item = presentation.items[index];
    if (item?.type !== "status") continue;
    const activeActivity = item.activities
      ?.slice()
      .reverse()
      .find((activity) => activity.outcome === undefined);
    if (activeActivity?.title) return activeActivity.title;
    if (item.title) return item.title;
  }
  return presentation.currentTitle;
}

type RunPhaseStage = 0 | 1 | 2 | 3;

const NON_TOOL_ACTIVITY_KINDS = new Set<RuntimeActivityPresentation["kind"]>([
  "interaction",
  "message",
  "recovery",
  "response",
  "review",
]);

function collectPresentationActivities(
  presentation: ReturnType<typeof projectRuntimeChatPresentation> | undefined,
): RuntimeActivityPresentation[] {
  if (!presentation) return [];
  const seen = new Map<string, RuntimeActivityPresentation>();
  for (const item of presentation.items) {
    if (item.type !== "status" || !item.activities) continue;
    for (const activity of item.activities) {
      seen.set(activity.activityId, activity);
    }
  }
  return [...seen.values()];
}

function resolveRunPhaseState(
  run: TeamHubRunStatus,
  presentation: ReturnType<typeof projectRuntimeChatPresentation> | undefined,
): {
  readonly stage: RunPhaseStage;
  readonly toolCount: number;
  readonly showLocalWaitStage: boolean;
} {
  const activities = collectPresentationActivities(presentation);
  const toolActivities = activities.filter(
    (activity) => !NON_TOOL_ACTIVITY_KINDS.has(activity.kind),
  );
  const toolCount = Math.max(
    toolActivities.length,
    presentation?.latestUsage?.tool_count ?? 0,
  );
  const hasActiveTool = toolActivities.some(
    (activity) => activity.outcome === undefined,
  );
  const hasActiveResponding = activities.some(
    (activity) =>
      activity.kind === "response" &&
      activity.title === "responding" &&
      activity.outcome === undefined,
  );
  const hasOutput =
    presentation?.items.some(
      (item) =>
        item.type === "message" ||
        (item.type === "status" && (item.outputs?.length ?? 0) > 0),
    ) ?? false;

  if (hasActiveResponding || (hasOutput && !hasActiveTool)) {
    return { stage: 3, toolCount, showLocalWaitStage: false };
  }
  if (hasActiveTool) {
    return { stage: 2, toolCount, showLocalWaitStage: false };
  }
  const queued =
    presentation?.currentStatus === "queued" ||
    (!presentation?.currentStatus &&
      (run.queued || (run.queue_ahead ?? 0) > 0));
  if (queued) {
    return { stage: 0, toolCount, showLocalWaitStage: true };
  }
  if (
    presentation?.currentStatus === "thinking" ||
    activities.some(
      (activity) =>
        activity.kind === "response" &&
        activity.title === "awaiting_model" &&
        activity.outcome === undefined,
    )
  ) {
    return { stage: 1, toolCount, showLocalWaitStage: false };
  }
  if (toolCount > 0) {
    return { stage: 2, toolCount, showLocalWaitStage: false };
  }
  return { stage: 1, toolCount, showLocalWaitStage: false };
}

function resolveRecoveryState(
  presentation: ReturnType<typeof projectRuntimeChatPresentation> | undefined,
): {
  readonly compacting: boolean;
  readonly retry?: ParsedModelRetryInfo;
} {
  const activities = collectPresentationActivities(presentation);
  let retry: ParsedModelRetryInfo | undefined;
  let compacting = false;
  for (let index = activities.length - 1; index >= 0; index -= 1) {
    const activity = activities[index];
    if (!activity || activity.kind !== "recovery") continue;
    if (
      !compacting &&
      activity.title === "context_compaction" &&
      activity.outcome === undefined
    ) {
      compacting = true;
    }
    if (!retry && activity.title === "model_retry") {
      retry = parseRecoveryRetryInfo(activity.entries) ?? {};
    }
  }
  return { compacting, ...(retry ? { retry } : {}) };
}

function LiveRunPhaseStepper({
  activeStage,
  showLocalWaitStage = false,
  toolCount,
}: {
  readonly activeStage: RunPhaseStage;
  readonly showLocalWaitStage?: boolean;
  readonly toolCount: number;
}) {
  const t = useT();
  const stages: readonly {
    readonly id: RunPhaseStage;
    readonly label: string;
  }[] = [
    ...(showLocalWaitStage
      ? [{ id: 0 as const, label: t(m.phaseQueued) }]
      : []),
    { id: 1, label: t(m.phaseThinking) },
    {
      id: 2,
      label:
        toolCount > 0
          ? t(m.phaseToolsCount, { count: toolCount })
          : t(m.phaseTools),
    },
    { id: 3, label: t(m.phaseWriting) },
  ];

  return (
    <ol
      aria-label={t(m.phaseStepperAria)}
      className="flex flex-wrap items-center gap-1 text-[11px] leading-none tabular-nums"
      data-active-stage={activeStage}
      data-testid="live-run-phase-stepper"
    >
      {stages.map((stage, index) => {
        const isCurrent = stage.id === activeStage;
        const isDone = stage.id < activeStage;
        return (
          <li className="inline-flex items-center gap-1" key={stage.id}>
            {index > 0 ? (
              <span
                aria-hidden="true"
                className={cn(
                  "h-px w-2.5",
                  isDone || isCurrent ? "bg-foreground/30" : "bg-border",
                )}
              />
            ) : null}
            <span
              aria-current={isCurrent ? "step" : undefined}
              className={cn(
                "inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 transition-colors",
                isCurrent
                  ? "bg-card font-medium text-foreground shadow-outline"
                  : isDone
                    ? "text-muted-foreground"
                    : "text-app-subtle/75",
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  isCurrent
                    ? "bg-[var(--telemetry-compute)] ring-2 ring-[var(--telemetry-compute)]/25"
                    : isDone
                      ? "bg-[var(--telemetry-ok)]"
                      : "bg-border",
                )}
              />
              <span>{stage.label}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}
