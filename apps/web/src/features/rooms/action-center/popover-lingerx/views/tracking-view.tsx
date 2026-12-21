import {
  AlertCircleIcon,
  ArrowUpRight01Icon,
  BellOffIcon,
  Calendar03Icon,
  CheckmarkCircle02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import { computeTomorrowMorningIso } from "@/features/action-home/action-home-model";
import {
  actionHomeFeedQueryKey,
  actionHomeFeedQueryOptions,
} from "@/features/action-home/action-home-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouTrackingItem,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/date-format";

import { SourceJumpLink } from "../../../source-jump-link";
import { SnoozePresetBar } from "../../action-center-items";
import { roomDisplayName } from "../../action-center-room-avatar";
import { actionCenterMessages as m } from "../../action-center.messages";
import {
  resolveTrackingItemSourceLink,
  roomMessageHref,
} from "../../live-center-rows";
import {
  needsYouInboxQueryKey,
  type SnoozePresetId,
} from "../../use-needs-you-inbox";
import {
  ActivityPopoverComposer,
  type ActivityPopoverComposerSubmitPayload,
} from "../activity-popover-composer";
import { resolveTrackingRoomTarget } from "../activity-popover-types";
import { activityPopoverMessages as pm } from "../activity-popover.messages";
import { PopoverMessageTimeline } from "../popover-message-timeline";
import {
  buildPopoverRoomReplyPayload,
  sendPopoverRoomMessage,
  usePopoverRoomMessages,
} from "../use-popover-room-messages";

export interface TrackingPopoverViewProps {
  readonly activeRoomId?: string;
  readonly currentActorId?: string;
  readonly item: TeamHubNeedsYouTrackingItem;
  readonly itemKey: string;
  readonly nowMs: number;
  readonly onClose: () => void;
  readonly onNavigate: () => void;
  readonly onSnooze?: (preset: SnoozePresetId) => Promise<void>;
  readonly onUnsnooze?: () => Promise<void>;
  readonly pending?: boolean;
  readonly roomsById: ReadonlyMap<string, TeamHubRoomListItem>;
  readonly tenantId: string;
}

export function TrackingPopoverView({
  activeRoomId,
  currentActorId,
  item,
  itemKey,
  nowMs,
  onClose,
  onNavigate,
  onSnooze,
  onUnsnooze,
  pending,
  roomsById,
  tenantId,
}: TrackingPopoverViewProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [acting, setActing] = useState<"complete" | "reschedule" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [latestRevision, setLatestRevision] = useState<number | null>(null);

  useEffect(() => {
    setLatestRevision(null);
    setActionError(null);
  }, [item.id]);

  const actionHomeQuery = useQuery(
    actionHomeFeedQueryOptions(client, tenantId),
  );
  const matchingActionHomeItem = actionHomeQuery.data?.items.find(
    (entry) => entry.tracking_item?.tracking_item_id === item.id,
  );
  // Never guess revision = 1; always use the authoritative revision returned by
  // Action Home or a prior mutation receipt.
  const resolvedRevision =
    latestRevision ?? matchingActionHomeItem?.tracking_item?.revision;
  const revisionLoading =
    resolvedRevision === undefined && actionHomeQuery.isPending;

  const roomTarget = resolveTrackingRoomTarget(item.source_ref, roomsById);
  const resolvedRoomTarget =
    roomTarget?.kind === "resolved" ? roomTarget : null;
  const unresolvedThreadTarget =
    roomTarget?.kind === "unresolved_thread" ? roomTarget : null;
  const targetRoom = resolvedRoomTarget
    ? roomsById.get(resolvedRoomTarget.roomId)
    : undefined;
  const sourceLink = resolveTrackingItemSourceLink(
    item.source_ref,
    tenantId,
    roomsById,
  );
  const unresolvedThreadHref = unresolvedThreadTarget
    ? roomMessageHref(
        tenantId,
        unresolvedThreadTarget.parentRoomId,
        unresolvedThreadTarget.messageId,
        roomsById,
        unresolvedThreadTarget.threadRootId,
      )
    : null;

  const contextMessages = usePopoverRoomMessages({
    activeRoomId,
    aroundMessageId: resolvedRoomTarget?.messageId,
    enabled: Boolean(resolvedRoomTarget?.roomId),
    limit: 16,
    roomId: resolvedRoomTarget?.roomId,
    tenantId,
    windowSize: 5,
  });

  const dueLabel =
    item.due_text ||
    (item.due_at ? formatDateTime(item.due_at, undefined, locale) : "");
  const kindLabel =
    item.kind === "question"
      ? t(m.trackingKindQuestion)
      : item.kind === "meeting"
        ? t(m.trackingKindMeeting)
        : t(m.trackingKindTodo);

  async function runTrackingAction(action: "complete" | "reschedule") {
    if (acting) return;
    setActing(action);
    setActionError(null);
    try {
      let revision = resolvedRevision;
      if (revision === undefined) {
        const refreshed = await actionHomeQuery.refetch();
        revision = refreshed.data?.items.find(
          (entry) => entry.tracking_item?.tracking_item_id === item.id,
        )?.tracking_item?.revision;
      }
      if (revision === undefined) {
        setActionError(t(pm.trackingRevisionMissingHint));
        return;
      }

      const updated = await teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
          {
            body:
              action === "reschedule"
                ? {
                    action: "reschedule",
                    due_at: computeTomorrowMorningIso(),
                    expected_revision: revision,
                  }
                : {
                    action: "complete",
                    expected_revision: revision,
                  },
            params: {
              path: {
                tenantId,
                trackingItemId: item.id,
              },
            },
          },
        ),
      );
      if (typeof updated?.revision === "number") {
        setLatestRevision(updated.revision);
      }
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: needsYouInboxQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: actionHomeFeedQueryKey(tenantId),
        }),
      ]);
      showToast({
        message:
          action === "complete"
            ? t(pm.markDoneSuccess)
            : t(pm.moveToTomorrowSuccess),
        tone: "neutral",
      });
      if (action === "complete") {
        onClose();
      }
    } catch (error) {
      if (error instanceof TeamHubError && error.status === 409) {
        const refreshed = await actionHomeQuery.refetch();
        const freshRev = refreshed.data?.items.find(
          (entry) => entry.tracking_item?.tracking_item_id === item.id,
        )?.tracking_item?.revision;
        if (typeof freshRev === "number") {
          setLatestRevision(freshRev);
        }
        void queryClient.invalidateQueries({
          queryKey: needsYouInboxQueryKey(tenantId),
        });
        setActionError(t(pm.trackingConflictRefreshedHint));
        return;
      }
      setActionError(
        error instanceof Error && error.message
          ? error.message
          : t(pm.trackingActionFailed),
      );
    } finally {
      setActing(null);
    }
  }

  async function handleReplySubmit(
    payload: ActivityPopoverComposerSubmitPayload,
  ) {
    if (!resolvedRoomTarget?.roomId) return;
    const destinationRoomId = payload.targetRoomId ?? resolvedRoomTarget.roomId;
    if (destinationRoomId !== resolvedRoomTarget.roomId) return;
    const { body, mentions } = buildPopoverRoomReplyPayload({
      body: payload.body,
      hasContextMessage: Boolean(resolvedRoomTarget.messageId),
      preferredAgent: targetRoom?.direct_peer,
      room: targetRoom,
    });
    await sendPopoverRoomMessage({
      attachments: payload.attachments,
      body,
      client,
      contextMessageIds: resolvedRoomTarget.messageId
        ? [resolvedRoomTarget.messageId]
        : undefined,
      idempotencyKey: payload.idempotencyKey,
      mentions,
      queryClient,
      roomId: resolvedRoomTarget.roomId,
      tenantId,
    });
    showToast({ message: t(pm.replySentToast), tone: "neutral" });
    void contextMessages.refetch();
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="activity-popover-tracking-view"
    >
      <div className="workspace-scrollbar flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <Icon
              className={cn(
                "shrink-0",
                item.overdue && !item.snoozed
                  ? "text-app-danger"
                  : "text-app-warning",
              )}
              icon={AlertCircleIcon}
              size={14}
            />
            <StatusPill tone="neutral">{kindLabel}</StatusPill>
            {item.overdue && !item.snoozed ? (
              <StatusPill tone="danger">{t(m.trackingOverdueBadge)}</StatusPill>
            ) : null}
            {item.snoozed && item.snoozed_until ? (
              <StatusPill tone="neutral">
                {t(m.snoozedUntil, {
                  time: formatDateTime(item.snoozed_until, undefined, locale),
                })}
              </StatusPill>
            ) : null}
            {dueLabel ? (
              <span className="ml-auto text-[11px] tabular-nums text-muted-foreground">
                {t(pm.trackingDueAt, { time: dueLabel })}
              </span>
            ) : null}
          </div>

          <h3 className="text-[16px] leading-6 font-semibold tracking-[-0.01em] text-foreground [overflow-wrap:anywhere]">
            {item.content}
          </h3>

          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <button
              className="inline-flex h-7.5 items-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
              data-testid="activity-popover-tracking-complete"
              disabled={acting !== null || revisionLoading}
              onClick={() => void runTrackingAction("complete")}
              type="button"
            >
              <Icon icon={CheckmarkCircle02Icon} size={13} />
              <span>{t(pm.markDone)}</span>
            </button>

            <button
              className="inline-flex h-7.5 items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
              data-testid="activity-popover-tracking-reschedule"
              disabled={acting !== null || revisionLoading}
              onClick={() => void runTrackingAction("reschedule")}
              type="button"
            >
              <Icon icon={Calendar03Icon} size={13} />
              <span>{t(pm.moveToTomorrow)}</span>
            </button>

            {item.snoozed && onUnsnooze ? (
              <button
                className="inline-flex h-7.5 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50"
                disabled={pending}
                onClick={() => void onUnsnooze()}
                type="button"
              >
                <Icon icon={BellOffIcon} size={12} />
                <span>{t(m.unsnooze)}</span>
              </button>
            ) : !item.snoozed && onSnooze ? (
              <SnoozePresetBar disabled={pending} onSnooze={onSnooze} />
            ) : null}

            {sourceLink && !roomTarget ? (
              sourceLink.external ? (
                <a
                  className="ml-auto inline-flex h-7.5 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  href={sourceLink.href}
                  onClick={onNavigate}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  <span>{t(pm.openSource)}</span>
                  <Icon icon={ArrowUpRight01Icon} size={12} />
                </a>
              ) : (
                <SourceJumpLink
                  className="ml-auto inline-flex h-7.5 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  onNavigate={onNavigate}
                  to={sourceLink.href}
                >
                  <span>{t(pm.openSource)}</span>
                  <Icon icon={ArrowUpRight01Icon} size={12} />
                </SourceJumpLink>
              )
            ) : null}
          </div>

          {actionError ? (
            <p
              className="rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
              data-testid="activity-popover-tracking-error"
              role="alert"
            >
              {actionError}
            </p>
          ) : null}
        </div>

        {unresolvedThreadTarget && unresolvedThreadHref ? (
          <div
            className="flex flex-col gap-2 rounded-xl border border-app-warning/40 bg-(--app-status-warning-surface) px-3.5 py-3 text-xs text-(--app-status-warning-text)"
            data-testid="activity-popover-tracking-thread-unresolved"
            role="status"
          >
            <p className="leading-5">{t(pm.trackingThreadUnresolvedHint)}</p>
            <div>
              <SourceJumpLink
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                onNavigate={onNavigate}
                to={unresolvedThreadHref}
              >
                <span>{t(pm.openInChat)}</span>
                <Icon icon={ArrowUpRight01Icon} size={12} />
              </SourceJumpLink>
            </div>
          </div>
        ) : null}

        {resolvedRoomTarget ? (
          <section
            aria-label={t(pm.conversationContextHeading)}
            className="flex flex-col gap-2"
          >
            <h4 className="text-xs font-medium text-muted-foreground">
              {t(pm.conversationContextHeading)}
            </h4>
            {contextMessages.isPending &&
            contextMessages.messages.length === 0 ? (
              <p className="text-xs text-muted-foreground" role="status">
                {t(commonMessages.loading)}
              </p>
            ) : (
              <PopoverMessageTimeline
                currentActorId={currentActorId}
                emptyLabel={t(pm.noRecentMessages)}
                highlightMessageId={resolvedRoomTarget.messageId}
                messages={contextMessages.messages}
                nowMs={nowMs}
                tenantId={tenantId}
              />
            )}
          </section>
        ) : null}
      </div>

      {resolvedRoomTarget ? (
        <ActivityPopoverComposer
          attachmentRoomId={resolvedRoomTarget.roomId}
          canSendToRoom
          helperHint={t(pm.composerReplyToChatHint, {
            target: targetRoom
              ? roomDisplayName(targetRoom)
              : t(pm.assistantFallback),
          })}
          itemKey={itemKey}
          onSubmit={handleReplySubmit}
          placeholder={t(pm.composerPlaceholderChat)}
          targetRoomId={resolvedRoomTarget.roomId}
        />
      ) : null}
    </div>
  );
}
