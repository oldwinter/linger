import { StopIcon } from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import {
  taskExecutionLifecycle,
  useTaskActivities,
} from "@/features/work-items/use-task-activities";
import { commonMessages } from "@/i18n/common.messages";
import { useTranslation } from "@/i18n/use-translation";

import { useInterfaceMode } from "../../../interface-mode/workspace-context";
import { selectPrimaryActiveTaskRun } from "../../../runtime-status/background-task-status-derive";
import { TaskConversationRun } from "../../../task-sidebar/adapters/task-conversation-dialog";
import { TaskInputBubble } from "../../../task-sidebar/adapters/task-input-bubble";
import type { TenantRunningTask } from "../../../use-room-activity";
import { workingDuration } from "../../../working-duration";
import { formatTaskElapsed } from "../../../working-now";
import { roomDisplayName } from "../../action-center-room-avatar";
import { actionCenterMessages as m } from "../../action-center.messages";
import {
  ActivityPopoverComposer,
  type ActivityPopoverComposerSubmitPayload,
} from "../activity-popover-composer";
import { formatPopoverError } from "../activity-popover-types";
import { activityPopoverMessages as pm } from "../activity-popover.messages";
import { PopoverMessageTimeline } from "../popover-message-timeline";
import {
  buildPopoverRoomReplyPayload,
  sendPopoverRoomMessage,
  usePopoverRoomMessages,
} from "../use-popover-room-messages";

export interface RunningTaskPopoverViewProps {
  readonly activeRoomId?: string;
  readonly currentActorId?: string;
  readonly dictationRoomId?: string;
  readonly itemKey: string;
  readonly now: number;
  readonly onJumpToRoom: (roomId: string, messageId?: string) => void;
  readonly onStopTask?: () => Promise<void>;
  readonly roomsById: ReadonlyMap<string, TeamHubRoomListItem>;
  readonly stopping?: boolean;
  readonly task: TenantRunningTask;
  readonly tenantId: string;
}

export function RunningTaskPopoverView({
  activeRoomId,
  currentActorId,
  dictationRoomId,
  itemKey,
  now,
  onJumpToRoom,
  onStopTask,
  roomsById,
  stopping,
  task,
  tenantId,
}: RunningTaskPopoverViewProps) {
  const { t } = useTranslation();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const interfaceMode = useInterfaceMode();
  const isSimpleMode = Boolean(interfaceMode?.simple);
  const [stopErrorCause, setStopErrorCause] = useState<unknown>(null);
  const stopError =
    stopErrorCause !== null
      ? formatPopoverError(stopErrorCause, t(m.actionFailed), isSimpleMode)
      : null;

  const activities = useTaskActivities({
    enabled: Boolean(task.task_id),
    taskId: task.task_id,
    tenantId,
  });
  const execution = activities.execution.data;
  const { active, paused } = taskExecutionLifecycle(execution);
  const live = active || paused;

  const conversation = useQuery({
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tasks/{taskId}/conversation", {
          params: { path: { taskId: task.task_id } },
        }),
      ),
    queryKey: ["teamhub", tenantId, "task-conversation", task.task_id],
    refetchInterval: live ? 3_000 : false,
    refetchIntervalInBackground: false,
    retry: false,
  });

  // Strictly bind running background task messaging & attachments to its
  // resolved work_room_id; never fall back to task.origin_room_id. Detect
  // parent-query failure (e.g. 403/404) explicitly so disabled child queries
  // cannot trap the view in an eternal "Connecting..." state.
  const workRoomId =
    activities.roomId || activities.item.data?.work_room_id || undefined;
  const workRoomError = Boolean(
    activities.item.isError ||
    activities.execution.isError ||
    activities.activities.isError,
  );
  const workRoomLoading =
    !workRoomId &&
    !workRoomError &&
    (activities.item.isPending ||
      (Boolean(activities.item.data) &&
        (activities.execution.isPending || activities.activities.isPending)));
  const targetRoom = workRoomId ? roomsById.get(workRoomId) : undefined;
  const messages = usePopoverRoomMessages({
    activeRoomId,
    enabled: Boolean(workRoomId),
    limit: 16,
    roomId: workRoomId,
    tenantId,
    windowSize: 8,
  });

  const activeRunStatus = useMemo(
    () =>
      selectPrimaryActiveTaskRun(activities.runStatuses) ??
      activities.runStatuses.at(-1),
    [activities.runStatuses],
  );

  const elapsed = formatTaskElapsed(task.started_at, now);
  const waitingApproval = task.status === "waiting_for_approval";

  async function handleStopTask() {
    if (!onStopTask || stopping) return;
    setStopErrorCause(null);
    try {
      await onStopTask();
    } catch (error) {
      setStopErrorCause(error ?? new Error(t(m.actionFailed)));
    }
  }

  async function handleSubmit(payload: ActivityPopoverComposerSubmitPayload) {
    const destinationRoomId = payload.targetRoomId ?? workRoomId;
    if (!destinationRoomId) return;
    const { body, mentions } = buildPopoverRoomReplyPayload({
      body: payload.body,
      room: roomsById.get(destinationRoomId) ?? targetRoom,
    });
    const idempotencyKey = payload.resolveIdempotencyKey({
      attachmentIds: payload.attachments.map((att) => att.clientId),
      body,
      kind: "room_message",
      mentionIds: mentions.map((mention) => mention.id),
      targetId: destinationRoomId,
    });
    await sendPopoverRoomMessage({
      attachments: payload.attachments,
      body,
      client,
      idempotencyKey,
      mentions,
      queryClient,
      roomId: destinationRoomId,
      tenantId,
    });
    showToast({ message: t(pm.replySentToast), tone: "neutral" });
    void messages.refetch();
  }

  const composerHint = workRoomId
    ? t(pm.composerWakeRunningTaskHint)
    : workRoomLoading
      ? t(pm.runningTaskRoomLoading)
      : t(pm.runningTaskRoomUnavailable);

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="activity-popover-running-task-view"
    >
      <div className="workspace-scrollbar flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <StatusPill tone={waitingApproval ? "warning" : "success"}>
              {waitingApproval
                ? t(m.waitingForApprovalBadge)
                : elapsed
                  ? t(m.runningFor, { duration: elapsed })
                  : t(m.runningTaskBadge)}
            </StatusPill>
            {onStopTask ? (
              <button
                aria-label={t(m.stopTaskAria, { title: task.title })}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-(--app-status-danger-text) transition-colors hover:border-(--app-status-danger-border) hover:bg-(--app-status-danger-surface) disabled:opacity-50"
                disabled={stopping}
                onClick={() => void handleStopTask()}
                type="button"
              >
                <Icon icon={StopIcon} size={12} />
                <span>{stopping ? t(m.stoppingRun) : t(m.stopRun)}</span>
              </button>
            ) : null}
          </div>

          <h3 className="text-[16px] leading-6 font-semibold tracking-[-0.01em] text-foreground [overflow-wrap:anywhere]">
            {task.title}
          </h3>
          {task.latest_summary ? (
            <p className="text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
              {task.latest_summary}
            </p>
          ) : null}
          {!workRoomId && !workRoomLoading ? (
            <p
              className="rounded-lg border border-app-warning/40 bg-(--app-status-warning-surface) px-3 py-2 text-xs text-(--app-status-warning-text)"
              data-testid="activity-popover-task-room-unavailable"
              role="status"
            >
              {t(pm.runningTaskRoomUnavailable)}
            </p>
          ) : null}
          {stopError ? (
            <p
              className="rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
              role="alert"
            >
              {stopError}
            </p>
          ) : null}
        </div>

        {(conversation.data?.inputs?.length ?? 0) > 0 ? (
          <div className="flex flex-col gap-2">
            {conversation.data?.inputs.map((input) =>
              input.source === "system" ? (
                <p
                  className="text-center text-xs text-muted-foreground"
                  key={input.id}
                >
                  {input.body}
                </p>
              ) : (
                <TaskInputBubble
                  authorKind={input.author.kind}
                  body={input.body}
                  key={input.id}
                />
              ),
            )}
          </div>
        ) : null}

        {activeRunStatus && workRoomId ? (
          <section
            aria-label={t(pm.liveTrajectoryHeading)}
            className="rounded-xl border border-border/80 bg-card/90 p-3"
          >
            <TaskConversationRun
              execution={execution}
              messages={messages.messages}
              onSelectMessage={(messageId, messageRoomId) =>
                onJumpToRoom(messageRoomId ?? workRoomId, messageId)
              }
              roomId={workRoomId}
              runStatus={activeRunStatus}
              tenantId={tenantId}
            />
          </section>
        ) : (
          <PopoverMessageTimeline
            currentActorId={currentActorId}
            emptyLabel={
              workRoomLoading
                ? t(commonMessages.loading)
                : workRoomId
                  ? t(pm.noRecentMessages)
                  : t(pm.runningTaskRoomUnavailable)
            }
            messages={messages.messages}
            nowMs={now}
            tenantId={tenantId}
          />
        )}
      </div>

      <ActivityPopoverComposer
        attachmentRoomId={workRoomId}
        canSendToRoom={Boolean(workRoomId)}
        dictationRoomId={dictationRoomId ?? workRoomId}
        disabled={!workRoomId}
        helperHint={composerHint}
        itemKey={itemKey}
        onSubmit={handleSubmit}
        placeholder={
          workRoomId
            ? t(pm.composerPlaceholderRun)
            : workRoomLoading
              ? t(pm.runningTaskRoomLoading)
              : t(pm.runningTaskRoomUnavailable)
        }
        targetRoomId={workRoomId}
        tenantId={tenantId}
      />
    </div>
  );
}

export interface ActiveRoomPopoverViewProps {
  readonly activeRoomId?: string;
  readonly currentActorId?: string;
  readonly dictationRoomId?: string;
  readonly isRunning?: boolean;
  readonly itemKey: string;
  readonly now: number;
  readonly onStopRoom?: (roomId: string) => void;
  readonly room: TeamHubRoomListItem;
  readonly sinceMs?: number;
  readonly stopping?: boolean;
  readonly tenantId: string;
}

export function ActiveRoomPopoverView({
  activeRoomId,
  currentActorId,
  dictationRoomId,
  isRunning = true,
  itemKey,
  now,
  onStopRoom,
  room,
  sinceMs,
  stopping,
  tenantId,
}: ActiveRoomPopoverViewProps) {
  const { t } = useTranslation();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const messages = usePopoverRoomMessages({
    activeRoomId,
    enabled: Boolean(room.id),
    limit: 20,
    roomId: room.id,
    tenantId,
    windowSize: 10,
  });

  const name = roomDisplayName(room);
  const duration = isRunning ? workingDuration(sinceMs, now) : null;

  async function handleSubmit(payload: ActivityPopoverComposerSubmitPayload) {
    const deliveryMode = isRunning ? payload.deliveryMode : undefined;
    const { body, mentions } = buildPopoverRoomReplyPayload({
      body: payload.body,
      preferredAgent: room.direct_peer,
      room,
    });
    const idempotencyKey = payload.resolveIdempotencyKey({
      attachmentIds: payload.attachments.map((att) => att.clientId),
      body,
      deliveryMode,
      kind: "room_message",
      mentionIds: mentions.map((mention) => mention.id),
      targetId: room.id,
    });
    await sendPopoverRoomMessage({
      attachments: payload.attachments,
      body,
      client,
      deliveryMode,
      idempotencyKey,
      mentions,
      queryClient,
      roomId: room.id,
      tenantId,
    });
    showToast({ message: t(pm.replySentToast), tone: "neutral" });
    void messages.refetch();
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="activity-popover-active-room-view"
    >
      <div className="workspace-scrollbar flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {isRunning ? (
              <StatusPill tone="info">
                {duration
                  ? t(m.workingFor, { duration: duration.short })
                  : t(m.workingNow)}
              </StatusPill>
            ) : (
              <StatusPill tone="neutral">
                {t(pm.conversationSubtitle)}
              </StatusPill>
            )}
            {room.kind === "thread" ? (
              <StatusPill tone="neutral">{t(m.threadBadge)}</StatusPill>
            ) : null}
          </div>

          {isRunning && onStopRoom ? (
            <button
              aria-label={t(m.stopRunAria, { name })}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50"
              data-testid="activity-popover-stop-room"
              disabled={stopping}
              onClick={() => onStopRoom(room.id)}
              type="button"
            >
              <Icon icon={StopIcon} size={12} />
              <span>{stopping ? t(m.stoppingRun) : t(m.stopRun)}</span>
            </button>
          ) : null}
        </div>

        <section
          aria-label={t(pm.conversationContextHeading)}
          className="flex flex-col gap-2"
        >
          <h4 className="text-xs font-medium text-muted-foreground">
            {t(pm.conversationContextHeading)}
          </h4>
          {messages.isPending && messages.messages.length === 0 ? (
            <p className="text-xs text-muted-foreground" role="status">
              {t(commonMessages.loading)}
            </p>
          ) : (
            <PopoverMessageTimeline
              currentActorId={currentActorId}
              emptyLabel={t(pm.noRecentMessages)}
              messages={messages.messages}
              nowMs={now}
              tenantId={tenantId}
            />
          )}
        </section>
      </div>

      <ActivityPopoverComposer
        attachmentRoomId={room.id}
        canSendToRoom
        dictationRoomId={dictationRoomId ?? room.id}
        helperHint={t(pm.composerReplyToChatHint, { target: name })}
        itemKey={itemKey}
        onSubmit={handleSubmit}
        placeholder={
          isRunning
            ? t(pm.composerPlaceholderRun)
            : t(pm.composerPlaceholderChat)
        }
        showDeliveryModeToggle={isRunning}
        targetRoomId={room.id}
        tenantId={tenantId}
      />
    </div>
  );
}
