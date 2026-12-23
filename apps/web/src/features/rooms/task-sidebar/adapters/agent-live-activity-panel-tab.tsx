import { ArrowLeft01Icon, Bug01Icon } from "@hugeicons/core-free-icons";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { ActorAvatar } from "../../members/actor-avatar";
import { Icon } from "@/components/ui/icon";
import { useOptionalDeveloperMode } from "@/features/developer-mode/developer-mode-context";
import { developerModeMessages } from "@/features/developer-mode/developer-mode.messages";
import { useT } from "@/i18n/use-translation";
import { OpenKitchenInlineViewport } from "@/features/open-kitchen";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { usePendingDecisionSince } from "../../cards/use-pending-decision-since";
import { roomMessagesInfiniteQueryOptions } from "../../room-queries";
import { RuntimeFailureDiagnosticsDetails } from "../../runtime-status/failure-diagnostics-card";
import {
  type FailureDiagnosticPackageMetadata,
  FailureDiagnosticsPackageButton,
} from "../../runtime-status/failure-diagnostics-package";
import { RuntimeActivityPath } from "../../runtime-status/runtime-activity-path-view";
import type { RuntimeActivityLifecycle } from "../../runtime-status/runtime-activity-path";
import {
  isRunWaitingOnDecision,
  runtimeBackgroundLabel,
  runtimeQueueLabel,
} from "../../runtime-status/runtime-live-status";
import { runtimeStatusMessages } from "../../runtime-status/runtime-status.messages";
import {
  type FollowLiveRun,
  useRuntimePresentationEventRecords,
} from "../../runtime-status/use-runtime-presentation-event-records";
import { PanelLoading } from "../panel-loading";
import { sidePanelMessages } from "../side-panel.messages";
import { activityPanelMessages as m } from "./activity-panel.messages";
import { TaskConversationProvider } from "./task-conversation-dialog";
import {
  latestRuntimeUsageEvent,
  TurnTelemetryHeader,
  turnTelemetryFromUsageEvent,
} from "./turn-telemetry-header";

const EMPTY_MESSAGES: readonly TeamHubMessage[] = [];

export function AgentLiveActivityPanelTab({
  activationKey,
  actorId,
  actorName,
  currentActorId,
  focusActivityId,
  focusActivityNonce,
  runStatusId,
  runId,
  hidden,
  messages = EMPTY_MESSAGES,
  messagesRoomId,
  onBack,
  onFollowLiveRun,
  onSelectMessage,
  backLabel,
  roomId,
  tenantId,
}: {
  activationKey?: number;
  actorId: string;
  actorName: string;
  currentActorId?: string;
  focusActivityId?: string;
  focusActivityNonce?: number;
  runStatusId?: string;
  runId?: string;
  hidden: boolean;
  messages?: readonly TeamHubMessage[];
  messagesRoomId: string;
  onBack?: () => void;
  onFollowLiveRun?: FollowLiveRun;
  onSelectMessage?: (messageId: string, roomId?: string) => void;
  backLabel?: string;
  roomId: string;
  tenantId: string;
}) {
  const t = useT();
  const devMode = useOptionalDeveloperMode();
  const back = backLabel ?? t(m.backToAgentInfo);
  const { client } = useTeamHubRuntime();
  // The sidebar supplies its parent Room's messages. A Thread Activity shares
  // the Thread conversation's existing query instead of reading that parent.
  const targetMessages = useInfiniteQuery({
    ...roomMessagesInfiniteQueryOptions(client, tenantId, roomId),
    enabled: !hidden && roomId !== messagesRoomId,
  });
  const activityMessages =
    roomId === messagesRoomId
      ? messages
      : (targetMessages.data?.pages.flatMap((page) => page.items) ??
        EMPTY_MESSAGES);
  const waitingDecisionSince = usePendingDecisionSince(
    activityMessages,
    currentActorId,
  );
  const events = useRuntimePresentationEventRecords({
    runStatusId: runStatusId ?? "",
    runId,
    actorId,
    enabled: !hidden,
    onFollowLiveRun,
    roomId,
    tenantId,
  });
  const hasEvents = events.items.length > 0;
  const pending = events.pending;
  const runStatus = events.runStatus;
  const liveUsage = useMemo(
    () => latestRuntimeUsageEvent(events.items),
    [events.items],
  );
  const compactionCount = useMemo(
    () =>
      events.items.filter(
        (record) =>
          record.event.type === "activity.started" &&
          record.event.kind === "recovery" &&
          record.event.title === "context_compaction",
      ).length,
    [events.items],
  );
  const liveTurnTelemetry = useMemo(
    () =>
      liveUsage
        ? turnTelemetryFromUsageEvent(liveUsage, {
            compactionCount,
            runCreatedAt: runStatus?.created_at,
          })
        : undefined,
    [compactionCount, liveUsage, runStatus?.created_at],
  );
  const hasRunStatus = Boolean(runStatus);
  const runStatusAgentName = runStatus?.agent.display_name;
  const runStatusAttemptCount = runStatus?.attempt_count;
  const runStatusFailedAt = runStatus?.finished_at ?? runStatus?.updated_at;
  const runStatusFailure = runStatus?.failure;
  const runStatusRoomId = runStatus?.room_id;
  const runStatusRunId = runStatus?.run_id;
  const runStatusStopReason = runStatus?.stop_reason;
  const runStatusVisibilityKind = runStatus?.visibility_kind;
  const runStatusVisibilityTitle = runStatus?.visibility_title;
  const runMetadata = useMemo<FailureDiagnosticPackageMetadata | undefined>(
    () =>
      hasRunStatus
        ? {
            agentDisplayName: runStatusAgentName || actorName,
            attemptCount: runStatusAttemptCount,
            failedAt: runStatusFailedAt,
            failure: runStatusFailure,
            roomId: runStatusRoomId,
            runId: runStatusRunId,
            stopReason: runStatusStopReason,
            visibilityKind: runStatusVisibilityKind,
            visibilityTitle: runStatusVisibilityTitle,
          }
        : runId
          ? {
              agentDisplayName: actorName,
              roomId,
              runId,
            }
          : undefined,
    [
      actorName,
      hasRunStatus,
      roomId,
      runId,
      runStatusAgentName,
      runStatusAttemptCount,
      runStatusFailedAt,
      runStatusFailure,
      runStatusRoomId,
      runStatusRunId,
      runStatusStopReason,
      runStatusVisibilityKind,
      runStatusVisibilityTitle,
    ],
  );
  const waitingForDecision =
    runStatus !== undefined &&
    isRunWaitingOnDecision(runStatus, events.items, waitingDecisionSince);
  const emptyLiveStatus =
    runStatus?.status === "active"
      ? runStatus.visibility_kind?.startsWith("background_")
        ? runtimeBackgroundLabel(t, runStatus)
        : runStatus.queued ||
            runStatus.visibility_kind === "starting" ||
            (runStatus.queue_ahead ?? 0) > 0 ||
            !hasEvents
          ? runtimeQueueLabel(t, runStatus.queue_ahead)
          : t(runtimeStatusMessages.stateWorking)
      : undefined;
  const emptyStopped = !hasEvents && runStatus?.status === "aborted";
  const hasTerminalFallback = emptyStopped && Boolean(runStatus?.failure);
  const lifecycle: RuntimeActivityLifecycle =
    !runStatus || runStatus.status === "active"
      ? "active"
      : runStatus.status === "aborted" &&
          runStatus.stop_reason !== "task_terminal"
        ? "interrupted"
        : "ended";

  return (
    <TaskConversationProvider
      onSelectMessage={onSelectMessage}
      roomId={roomId}
      tenantId={tenantId}
    >
      <div
        className={hidden ? "hidden" : "flex h-full min-h-0 flex-col bg-card"}
        data-testid="agent-live-activity-panel"
        data-run-id={runId}
        hidden={hidden || undefined}
        inert={hidden || undefined}
      >
        <header className="flex min-h-14 shrink-0 items-center gap-2.5 bg-card px-4 py-2">
          {onBack ? (
            <button
              aria-label={back}
              className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
              onClick={onBack}
              title={back}
              type="button"
            >
              <Icon icon={ArrowLeft01Icon} size={16} />
            </button>
          ) : null}
          <ActorAvatar
            actorId={actorId}
            kind="agent"
            name={actorName}
            size="xs"
          />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-sm font-semibold text-foreground">
              {t(m.agentActivity, { name: actorName })}
            </h2>
            <p className="truncate text-xs font-normal leading-4 text-app-muted">
              {t(
                pending ||
                  hasEvents ||
                  emptyLiveStatus ||
                  emptyStopped ||
                  waitingForDecision
                  ? m.activity
                  : m.waitingForActivity,
              )}
            </p>
          </div>
          {devMode?.state.enabled && (runStatus?.run_id || runId) ? (
            <button
              aria-label={t(developerModeMessages.inspectTrace)}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-border px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
              onClick={() => {
                const resolvedRunId = runStatus?.run_id ?? runId!;
                devMode.openTraceTarget({
                  id: resolvedRunId,
                  roomId: runStatus?.room_id ?? roomId,
                  runId: resolvedRunId,
                  agentName: runStatus?.agent.display_name || actorName,
                  title: runStatus?.visibility_title,
                  createdAt: runStatus?.created_at,
                });
              }}
              title={t(developerModeMessages.inspectTrace)}
              type="button"
            >
              <Icon icon={Bug01Icon} size={13} />
              <span>{t(developerModeMessages.viewTraceButton)}</span>
            </button>
          ) : null}
          {!hidden &&
          runStatus?.status === "aborted" &&
          (Boolean(runStatus.failure) ||
            runStatus.stop_reason !== "task_terminal") ? (
            <FailureDiagnosticsPackageButton
              metadata={runMetadata!}
              records={events.items}
            />
          ) : null}
        </header>
        {liveUsage && liveTurnTelemetry ? (
          <TurnTelemetryHeader
            liveUsage={liveUsage}
            runCreatedAt={runStatus?.created_at}
            telemetry={liveTurnTelemetry}
          />
        ) : null}
        {!hidden ? (
          <OpenKitchenInlineViewport
            agentId={actorId}
            roomId={roomId}
            runRef={runId}
            variant="panel"
          />
        ) : null}
        {events.error && !hasEvents && !waitingForDecision ? (
          <LiveActivityState
            detail={t(m.activityLoadFailedDetail)}
            title={t(m.activityLoadFailedTitle)}
          />
        ) : pending && !waitingForDecision ? (
          <PanelLoading label={t(sidePanelMessages.loadingActivity)} />
        ) : hasEvents || emptyLiveStatus || waitingForDecision ? (
          <RuntimeActivityPath
            key={`${activationKey}:${hidden}:${runId ?? runStatusId}`}
            emptyLiveStatus={emptyLiveStatus}
            focusActivityId={focusActivityId}
            focusActivityNonce={focusActivityNonce}
            lifecycle={lifecycle}
            queueAhead={runStatus?.queue_ahead}
            messages={activityMessages}
            onSelectMessage={onSelectMessage}
            records={events.items}
            roomId={roomId}
            runMetadata={runMetadata}
            startedAt={runStatus?.created_at}
            updatedAt={runStatus?.updated_at}
            waitingForDecision={waitingForDecision}
          />
        ) : hasTerminalFallback && runStatus ? (
          <div
            className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto px-4 py-4"
            data-testid="agent-activity-terminal-fallback"
          >
            <div className="rounded-xl border border-border bg-app-surface-soft/50 p-3.5">
              <p className="mb-2 text-xs text-app-muted">
                {t(runtimeStatusMessages.failureNoEventsDetail)}
              </p>
              <RuntimeFailureDiagnosticsDetails
                agentDisplayName={runStatus.agent.display_name || actorName}
                attemptCount={runStatus.attempt_count}
                failedAt={runStatus.finished_at ?? runStatus.updated_at}
                failure={runStatus.failure}
                roomId={runStatus.room_id}
                runId={runStatus.run_id}
                stopReason={runStatus.stop_reason}
                visibilityKind={runStatus.visibility_kind}
                visibilityTitle={runStatus.visibility_title}
              />
            </div>
          </div>
        ) : emptyStopped ? (
          <LiveActivityState title={t(runtimeStatusMessages.runStopped)} />
        ) : (
          <LiveActivityState
            detail={t(m.noActivityDetail)}
            title={t(m.noActivityTitle)}
          />
        )}
      </div>
    </TaskConversationProvider>
  );
}

function LiveActivityState({
  detail,
  title,
}: {
  detail?: string;
  title: string;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center">
      <h3 className="text-sm font-semibold text-app-ink">{title}</h3>
      {detail ? (
        <p className="mt-1.5 max-w-64 text-xs leading-5 text-app-muted">
          {detail}
        </p>
      ) : null}
    </div>
  );
}
