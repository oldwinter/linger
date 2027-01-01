import { BellOffIcon } from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { formatDateTime } from "@/lib/date-format";

import { AgentTaskDecisionCard } from "../../../task-sidebar/agent-task-sidebar/agent-task-decision-card";
import { formatCompactRelativeTime } from "../../../task-sidebar/agent-task-sidebar/agent-task-sidebar-model";
import { agentTaskSidebarMessages as sm } from "../../../task-sidebar/agent-task-sidebar/agent-task-sidebar.messages";
import {
  decisionSnoozeTarget,
  SnoozePresetBar,
} from "../../action-center-items";
import { actionCenterMessages as m } from "../../action-center.messages";
import { liveCenterLayoutMessages as lm } from "../../live-center-layout.messages";
import type { SnoozePresetId } from "../../use-needs-you-inbox";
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

export interface DecisionPopoverViewProps {
  readonly activeRoomId?: string;
  readonly currentActorId?: string;
  readonly decision: TeamHubNeedsYouDecisionItem;
  readonly dictationRoomId?: string;
  readonly itemKey: string;
  readonly nowMs: number;
  readonly onDecisionSubmitted?: () => void;
  readonly onSnooze?: (preset: SnoozePresetId) => Promise<void>;
  readonly onUnsnooze?: () => Promise<void>;
  readonly pending?: boolean;
  readonly roomsById: ReadonlyMap<string, TeamHubRoomListItem>;
  readonly tenantId: string;
}

export function DecisionPopoverView({
  activeRoomId,
  currentActorId,
  decision,
  dictationRoomId,
  itemKey,
  nowMs,
  onDecisionSubmitted,
  onSnooze,
  onUnsnooze,
  pending,
  roomsById,
  tenantId,
}: DecisionPopoverViewProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const room = roomsById.get(decision.room_id);
  const snoozeTarget = decisionSnoozeTarget(decision);
  const contextMessages = usePopoverRoomMessages({
    activeRoomId,
    aroundMessageId: decision.message_id,
    enabled: Boolean(decision.room_id),
    limit: 20,
    roomId: decision.room_id,
    tenantId,
    windowSize: 5,
  });

  async function handleFollowUpSubmit(
    payload: ActivityPopoverComposerSubmitPayload,
  ) {
    const contextMessageIds = decision.message_id
      ? [decision.message_id]
      : undefined;
    const { body, mentions } = buildPopoverRoomReplyPayload({
      body: payload.body,
      hasContextMessage: Boolean(contextMessageIds?.length),
      preferredAgent: decision.card?.requester
        ? { ...decision.card.requester, tenant_id: tenantId }
        : undefined,
      room,
    });
    const idempotencyKey = payload.resolveIdempotencyKey({
      attachmentIds: payload.attachments.map((att) => att.clientId),
      body,
      contextMessageIds,
      kind: "room_message",
      mentionIds: mentions.map((mention) => mention.id),
      targetId: decision.room_id,
    });
    await sendPopoverRoomMessage({
      attachments: payload.attachments,
      body,
      client,
      contextMessageIds,
      idempotencyKey,
      mentions,
      queryClient,
      roomId: decision.room_id,
      tenantId,
    });
    showToast({ message: t(pm.replySentToast), tone: "neutral" });
    void contextMessages.refetch();
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="activity-popover-decision-view"
    >
      <div className="workspace-scrollbar flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone="warning">{t(sm.statusNeedsYou)}</StatusPill>
            {decision.snoozed && decision.snoozed_until ? (
              <StatusPill tone="neutral">
                {t(m.snoozedUntil, {
                  time: formatDateTime(
                    decision.snoozed_until,
                    undefined,
                    locale,
                  ),
                })}
              </StatusPill>
            ) : null}
            <div className="ml-auto flex items-center gap-1.5">
              {decision.snoozed && onUnsnooze ? (
                <button
                  aria-label={t(lm.rowAction, {
                    action: t(m.unsnooze),
                    target: snoozeTarget,
                  })}
                  className="inline-flex h-7 items-center gap-1 rounded-full border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50"
                  disabled={pending}
                  onClick={() => void onUnsnooze()}
                  type="button"
                >
                  <Icon icon={BellOffIcon} size={12} />
                  <span>{t(m.unsnooze)}</span>
                </button>
              ) : onSnooze ? (
                <SnoozePresetBar
                  disabled={pending}
                  onSnooze={onSnooze}
                  targetLabel={snoozeTarget}
                />
              ) : null}
              <span className="text-[11px] tabular-nums text-muted-foreground">
                {formatCompactRelativeTime(decision.created_at, nowMs, locale)}
              </span>
            </div>
          </div>

          <h3 className="text-[16px] leading-6 font-semibold tracking-[-0.01em] text-foreground [overflow-wrap:anywhere]">
            {decision.card?.title || decision.room_name}
          </h3>
        </div>

        {/* Featured Decision Card (quick-reply / approval / draft-first hash lock) */}
        <AgentTaskDecisionCard
          currentActorId={
            currentActorId ?? decision.card?.decision_owner?.id ?? ""
          }
          decision={decision}
          onRefreshed={() => void contextMessages.refetch()}
          onResolved={onDecisionSubmitted}
          tenantId={tenantId}
        />

        {/* Surrounding conversation context */}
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
              highlightMessageId={decision.message_id}
              messages={contextMessages.messages}
              nowMs={nowMs}
              tenantId={tenantId}
            />
          )}
        </section>
      </div>

      <ActivityPopoverComposer
        attachmentRoomId={decision.room_id}
        canSendToRoom={Boolean(decision.room_id)}
        dictationRoomId={dictationRoomId ?? decision.room_id}
        helperHint={t(pm.composerReplyToChatHint, {
          target: decision.room_name || t(pm.assistantFallback),
        })}
        itemKey={itemKey}
        onSubmit={handleFollowUpSubmit}
        placeholder={t(pm.composerPlaceholderDecision)}
        targetRoomId={decision.room_id}
        tenantId={tenantId}
      />
    </div>
  );
}
