import {
  AlertCircleIcon,
  Cancel01Icon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { teamHubErrorText } from "@/features/teamhub/teamhub-error-text";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import { useInterfaceMode } from "../../../interface-mode/workspace-context";
import {
  roomRunStatusesQueryKey,
  tenantRoomActivityQueryKey,
} from "../../../room-queries";
import { RuntimeFailureDiagnosticsDetails } from "../../../runtime-status/failure-diagnostics-card";
import { runtimeFailureMessage } from "../../../runtime-status/runtime-failure-message";
import type { TenantFailedRoomRun } from "../../../use-room-activity";
import { formatLatestActivityStage } from "../../action-center-failure-distribution";
import { roomDisplayName } from "../../action-center-room-avatar";
import { actionCenterMessages as m } from "../../action-center.messages";
import { liveCenterDismissMessages as dm } from "../../live-center-dismiss.messages";
import { markReadCursorForRoom } from "../../use-live-center-actions";
import {
  ActivityPopoverComposer,
  type ActivityPopoverComposerSubmitPayload,
} from "../activity-popover-composer";
import { activityPopoverMessages as pm } from "../activity-popover.messages";
import { PopoverMessageTimeline } from "../popover-message-timeline";
import {
  buildPopoverRoomReplyPayload,
  sendPopoverRoomMessage,
  usePopoverRoomMessages,
} from "../use-popover-room-messages";

export interface AttentionPopoverViewProps {
  readonly activeRoomId?: string;
  readonly currentActorId?: string;
  readonly dictationRoomId?: string;
  readonly dismissing?: boolean;
  readonly failed: boolean;
  readonly failedRun?: TenantFailedRoomRun;
  readonly itemKey: string;
  readonly markingRead?: boolean;
  readonly mentions: number;
  readonly nowMs: number;
  readonly onDismissFailedRun?: (runId: string) => void;
  readonly onMarkRead?: (room: TeamHubRoomListItem) => Promise<void> | void;
  readonly onOpenFailedRunLogs?: (
    failedRun: TenantFailedRoomRun,
    targetHref?: string,
  ) => void;
  readonly room?: TeamHubRoomListItem;
  readonly roomHref?: string;
  readonly tenantId: string;
  readonly unavailableMessage?: string;
}

export function AttentionPopoverView({
  activeRoomId,
  currentActorId,
  dictationRoomId,
  dismissing = false,
  failed,
  failedRun,
  itemKey,
  markingRead = false,
  mentions,
  nowMs,
  onDismissFailedRun,
  onMarkRead,
  onOpenFailedRunLogs,
  room,
  roomHref,
  tenantId,
  unavailableMessage,
}: AttentionPopoverViewProps) {
  const { t } = useTranslation();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const interfaceMode = useInterfaceMode();
  const isSimpleMode = Boolean(interfaceMode?.simple);

  const [resuming, setResuming] = useState(false);
  const [resumeHint, setResumeHint] = useState<string | null>(null);
  const retryingRunIdsRef = useRef(new Set<string>());

  const resolvedRoomId = room?.id;
  const messages = usePopoverRoomMessages({
    activeRoomId,
    enabled: Boolean(resolvedRoomId),
    limit: 20,
    roomId: resolvedRoomId,
    tenantId,
    windowSize: 8,
  });

  const name = room ? roomDisplayName(room) : t(pm.assistantFallback);
  const canMarkRead = Boolean(
    room &&
    mentions > 0 &&
    onMarkRead &&
    markReadCursorForRoom(room) !== undefined,
  );
  const canRetryRun = Boolean(
    room && failed && failedRun?.run_id && failedRun.room_id,
  );

  async function handleRetryRun() {
    const runId = failedRun?.run_id;
    const roomId = failedRun?.room_id;
    if (!runId || !roomId || resuming || retryingRunIdsRef.current.has(runId)) {
      return;
    }
    retryingRunIdsRef.current.add(runId);
    setResuming(true);
    setResumeHint(null);
    try {
      const result = await teamHubData(
        client.api.POST("/v1/rooms/{roomId}/runs/{runId}/resume", {
          body: { request_id: createTeamHubIdempotencyKey() },
          params: {
            path: {
              roomId,
              runId,
            },
          },
        }),
      );
      const status = result?.status;
      if (status === "resumed") {
        showToast({ message: t(pm.failedResumeSuccess), tone: "neutral" });
      } else if (status === "already_resumed" || status === "already_active") {
        setResumeHint(t(pm.failedAlreadyResumedHint));
      } else {
        // Explicit `not_resumable` or any unrecognized status must not be
        // treated as a successful resume.
        setResumeHint(t(pm.failedNonResumableHint));
      }

      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: tenantRoomActivityQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: roomRunStatusesQueryKey(tenantId, roomId),
        }),
      ]);
      if (status === "resumed" || status === "already_active") {
        void messages.refetch();
      }
    } catch (error) {
      const nonResumable =
        error instanceof TeamHubError &&
        (error.status === 400 ||
          error.status === 404 ||
          error.status === 409 ||
          error.status === 422);
      setResumeHint(
        nonResumable || isSimpleMode
          ? t(pm.failedNonResumableHint)
          : error instanceof TeamHubError
            ? formatSafeUiError(error, teamHubErrorText(error, t))
            : formatSafeUiError(error, t(pm.failedNonResumableHint)),
      );
    } finally {
      retryingRunIdsRef.current.delete(runId);
      setResuming(false);
    }
  }

  async function handleReplySubmit(
    payload: ActivityPopoverComposerSubmitPayload,
  ) {
    if (!room) return;
    const destinationRoomId = payload.targetRoomId ?? room.id;
    if (destinationRoomId !== room.id) return;
    const { body, mentions: replyMentions } = buildPopoverRoomReplyPayload({
      body: payload.body,
      preferredAgent: room.direct_peer,
      room,
    });
    const idempotencyKey = payload.resolveIdempotencyKey({
      attachmentIds: payload.attachments.map((att) => att.clientId),
      body,
      kind: "room_message",
      mentionIds: replyMentions.map((mention) => mention.id),
      targetId: room.id,
    });
    await sendPopoverRoomMessage({
      attachments: payload.attachments,
      body,
      client,
      idempotencyKey,
      mentions: replyMentions,
      queryClient,
      roomId: room.id,
      tenantId,
    });
    if (canMarkRead) {
      await onMarkRead?.(room);
    }
    showToast({ message: t(pm.replySentToast), tone: "neutral" });
    void messages.refetch();
  }

  const simpleFailureHeadline = failedRun?.failure
    ? runtimeFailureMessage(t, failedRun.failure)
    : t(pm.failedSummarySimple);

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="activity-popover-attention-view"
    >
      <div className="workspace-scrollbar flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
        {!room ? (
          <div
            className="flex items-start gap-2.5 rounded-xl border border-app-warning/40 bg-(--app-status-warning-surface) px-3.5 py-3 text-xs text-(--app-status-warning-text)"
            data-testid="activity-popover-thread-unavailable"
            role="status"
          >
            <Icon
              className="mt-0.5 shrink-0"
              icon={AlertCircleIcon}
              size={15}
            />
            <p className="min-w-0 leading-5 [overflow-wrap:anywhere]">
              {unavailableMessage ?? t(pm.attentionThreadUnavailable)}
            </p>
          </div>
        ) : (
          <>
            <div className="flex flex-col gap-2.5">
              <div className="flex flex-wrap items-center gap-2">
                {failed ? (
                  <StatusPill tone="danger">{t(m.runFailed)}</StatusPill>
                ) : null}
                {mentions > 0 ? (
                  <StatusPill tone="warning">
                    {t(m.unreadMentions, { count: mentions })}
                  </StatusPill>
                ) : null}

                <div className="ml-auto flex flex-wrap items-center gap-1.5">
                  {canRetryRun ? (
                    <button
                      className="inline-flex h-7 items-center gap-1 rounded-lg bg-foreground px-2.5 text-xs font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
                      data-testid="activity-popover-retry-run"
                      disabled={resuming}
                      onClick={() => void handleRetryRun()}
                      type="button"
                    >
                      <Icon
                        className={cn(resuming && "motion-safe:animate-spin")}
                        icon={RefreshIcon}
                        size={12}
                      />
                      <span>
                        {resuming
                          ? t(pm.failedRetryingButton)
                          : t(pm.failedRetryButton)}
                      </span>
                    </button>
                  ) : null}

                  {failed && failedRun?.run_id && onDismissFailedRun ? (
                    <button
                      className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
                      data-testid="activity-popover-dismiss-failed"
                      data-voice-close="true"
                      disabled={dismissing}
                      onClick={() => onDismissFailedRun(failedRun.run_id)}
                      type="button"
                    >
                      <Icon icon={Cancel01Icon} size={12} />
                      <span>
                        {dismissing
                          ? t(dm.dismissingFailedRun)
                          : t(dm.dismissFailedRun)}
                      </span>
                    </button>
                  ) : null}

                  {canMarkRead ? (
                    <button
                      className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
                      data-testid="activity-popover-mark-read"
                      disabled={markingRead}
                      onClick={() => void onMarkRead?.(room)}
                      type="button"
                    >
                      <Icon icon={Tick02Icon} size={12} />
                      <span>
                        {markingRead ? t(m.markingAsRead) : t(pm.markAsRead)}
                      </span>
                    </button>
                  ) : null}
                </div>
              </div>

              {resumeHint ? (
                <p
                  className="rounded-xl border border-app-warning/35 bg-(--app-status-warning-surface) px-3 py-2 text-xs text-(--app-status-warning-text)"
                  data-testid="activity-popover-resume-hint"
                  role="status"
                >
                  {resumeHint}
                </p>
              ) : null}

              {failedRun ? (
                isSimpleMode ? (
                  <div
                    className="flex items-start gap-2.5 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3.5 py-3 text-xs text-(--app-status-danger-text)"
                    data-testid="activity-popover-simple-failure-summary"
                  >
                    <Icon
                      className="mt-0.5 shrink-0"
                      icon={AlertCircleIcon}
                      size={15}
                    />
                    <p className="min-w-0 leading-5 [overflow-wrap:anywhere]">
                      {simpleFailureHeadline}
                    </p>
                  </div>
                ) : (
                  <div className="rounded-xl border border-border/80 bg-card/90 p-3">
                    <RuntimeFailureDiagnosticsDetails
                      agentDisplayName={failedRun.agent_display_name}
                      attemptCount={failedRun.attempt_count}
                      failedAt={failedRun.failed_at}
                      failure={failedRun.failure}
                      latestActivity={formatLatestActivityStage(
                        failedRun.latest_activity,
                        t,
                      )}
                      onViewLogs={
                        onOpenFailedRunLogs
                          ? () => onOpenFailedRunLogs(failedRun, roomHref)
                          : undefined
                      }
                      roomId={failedRun.room_id}
                      roomName={name}
                      runId={failedRun.run_id}
                      statusRoomId={failedRun.status_room_id}
                      visibilityKind={failedRun.visibility_kind}
                    />
                  </div>
                )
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
                  nowMs={nowMs}
                  tenantId={tenantId}
                />
              )}
            </section>
          </>
        )}
      </div>

      <ActivityPopoverComposer
        attachmentRoomId={resolvedRoomId}
        canSendToRoom={Boolean(resolvedRoomId)}
        dictationRoomId={dictationRoomId ?? resolvedRoomId}
        disabled={!resolvedRoomId}
        helperHint={
          resolvedRoomId
            ? t(pm.composerReplyToChatHint, { target: name })
            : (unavailableMessage ?? t(pm.attentionThreadUnavailable))
        }
        itemKey={itemKey}
        onSubmit={handleReplySubmit}
        placeholder={
          resolvedRoomId
            ? t(pm.composerPlaceholderChat)
            : (unavailableMessage ?? t(pm.attentionThreadUnavailable))
        }
        targetRoomId={resolvedRoomId}
        tenantId={tenantId}
      />
    </div>
  );
}
