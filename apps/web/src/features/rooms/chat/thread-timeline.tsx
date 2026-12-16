import {
  Fragment,
  useCallback,
  useMemo,
  useState,
  type PropsWithChildren,
  type ReactNode,
} from "react";

import { Button } from "@/components/ui/button";
import type {
  TeamHubMessage,
  TeamHubRoomRunRedeliverResult,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT, useTranslation } from "@/i18n/use-translation";

import type { ResumeRoomRunFn } from "../runtime-status/restart-resume-button";
import {
  EMPTY_SCOPE_KEY,
  TerminalRunNoticeRows,
  type AgentRunStatusView,
} from "./agent-streaming-status-dock";
import { chatMessages } from "./chat.messages";
import {
  consecutiveAnswerReceiptGroups,
  type AnswerReceiptRun,
} from "./decision-answer-receipt";
import { DecisionAnswerReceiptBubble } from "./decision-answer-receipt-bubble";

import {
  formatMessageTime,
  isRoomNotice,
  messageStartsConversation,
} from "./message-grouping";
import { JumpToLatestButton } from "./jump-to-latest-button";
import {
  anchorTerminalRunNotices,
  type AnchoredTerminalRunNotice,
  type TimelineAnchorPending,
} from "./terminal-run-anchoring";
import type { useRoomTimelineScroll } from "./use-room-timeline-scroll";

const EMPTY_TERMINAL_RUN_NOTICES: readonly AgentRunStatusView[] = [];
const EMPTY_PENDING_ANCHORS: readonly TimelineAnchorPending[] = [];

export interface ThreadTerminalRunNoticesConfig {
  onOpenAgentActivity?: (
    actorId: string,
    runStatusId?: string,
    runId?: string,
  ) => void;
  redeliverRoomRun?: (runId: string) => Promise<TeamHubRoomRunRedeliverResult>;
  resumeRoomRun?: ResumeRoomRunFn;
  rows: readonly AgentRunStatusView[];
  scopeKey?: readonly string[];
}

/** The Thread's root Message, then its replies in conversation groups, with
 * pending replies passed as children. */
export function ThreadTimeline({
  agentWorking,
  canLoadEarlier,
  children,
  currentActorId,
  hasPending,
  isError = false,
  loadingEarlier,
  onLoadEarlier,
  onRetry,
  onRetryOpen,
  openError,
  opening,
  pendingAnchors = EMPTY_PENDING_ANCHORS,
  renderMessage,
  renderPendingMessage,
  replies,
  rootMessage,
  terminalRunNotices,
  timeline,
}: PropsWithChildren<{
  agentWorking: boolean;
  canLoadEarlier: boolean;
  currentActorId?: string;
  hasPending: boolean;
  isError?: boolean;
  loadingEarlier: boolean;
  onLoadEarlier: () => void;
  onRetry?: () => void;
  onRetryOpen?: () => void;
  openError?: string | null;
  opening: boolean;
  pendingAnchors?: readonly TimelineAnchorPending[];
  renderMessage: (
    message: TeamHubMessage,
    showAuthor: boolean,
    reply: boolean,
  ) => ReactNode;
  renderPendingMessage?: (
    clientId: string,
    index: number,
    hasLeadingNotice: boolean,
  ) => ReactNode;
  replies: TeamHubMessage[];
  rootMessage: TeamHubMessage;
  terminalRunNotices?: ThreadTerminalRunNoticesConfig;
  timeline: ReturnType<typeof useRoomTimelineScroll>;
}>) {
  const t = useT();
  const [expandedRunIds, setExpandedRunIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const toggleExpanded = useCallback((runId: string) => {
    setExpandedRunIds((current) => {
      const next = new Set(current);
      if (next.has(runId)) next.delete(runId);
      else next.add(runId);
      return next;
    });
  }, []);
  const answerReceiptAt = useMemo(() => {
    const runs = consecutiveAnswerReceiptGroups(replies, {
      currentActorId,
      t,
    });
    const covered = new Set<number>();
    const starts = new Map<number, AnswerReceiptRun>();
    for (const run of runs) {
      starts.set(run.start, run);
      for (let index = run.start + 1; index <= run.end; index += 1) {
        covered.add(index);
      }
    }
    return { covered, starts };
  }, [currentActorId, replies, t]);
  const noticeRows = terminalRunNotices?.rows ?? EMPTY_TERMINAL_RUN_NOTICES;
  const anchoredTerminalRuns = useMemo(() => {
    if (noticeRows.length === 0) {
      return anchorTerminalRunNotices<AgentRunStatusView>({
        blocks: [],
        pendingMessages: [],
        rows: noticeRows,
      });
    }
    const visibleBlocks = replies.flatMap((message, index) =>
      answerReceiptAt.covered.has(index)
        ? []
        : [{ createdAt: message.created_at, index }],
    );
    return anchorTerminalRunNotices({
      blocks: visibleBlocks,
      pendingMessages: pendingAnchors,
      rows: noticeRows,
    });
  }, [answerReceiptAt.covered, noticeRows, pendingAnchors, replies]);
  const renderTerminalNoticeSlot = (
    slot: readonly AnchoredTerminalRunNotice<AgentRunStatusView>[] | undefined,
  ) =>
    slot && slot.length > 0 && terminalRunNotices ? (
      <TerminalRunNoticeRows
        anchoredRows={slot}
        expandedRunIds={expandedRunIds}
        onOpenAgentActivity={terminalRunNotices.onOpenAgentActivity}
        onToggleExpanded={toggleExpanded}
        redeliverRoomRun={terminalRunNotices.redeliverRoomRun}
        resumeRoomRun={terminalRunNotices.resumeRoomRun}
        scopeKey={terminalRunNotices.scopeKey ?? EMPTY_SCOPE_KEY}
        t={t}
      />
    ) : null;
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        aria-busy={opening || undefined}
        aria-label={t(chatMessages.threadTimeline)}
        data-voice-scroll="thread"
        className="workspace-scrollbar min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-3 pt-3 pb-10 [overflow-anchor:none]"
        data-initial-scroll-ready={timeline.initialScrollReady}
        data-thread-loading={opening || undefined}
        onScroll={(event) => timeline.recordTimelineScroll(event.currentTarget)}
        ref={timeline.timelineRef}
      >
        <ConversationTime at={rootMessage.created_at} />
        {renderMessage(rootMessage, true, false)}
        {opening ? (
          <div className="mt-4 space-y-3" data-testid="thread-panel-loading">
            <p className="text-[12px] font-medium text-app-muted">
              {t(chatMessages.openingThread)}
            </p>
            <div className="h-16 motion-safe:animate-pulse rounded-lg bg-app-hover" />
            <div className="h-16 motion-safe:animate-pulse rounded-lg bg-app-hover" />
          </div>
        ) : null}
        {openError ? (
          <div
            className="mt-4 flex items-center justify-between gap-3 rounded-lg border border-app-border bg-app-surface-soft px-3 py-2.5 text-xs text-app-danger"
            role="alert"
          >
            <p className="min-w-0 flex-1">{openError}</p>
            {onRetryOpen ? (
              <Button onClick={onRetryOpen} size="compact" tone="secondary">
                {t(commonMessages.retry)}
              </Button>
            ) : null}
          </div>
        ) : null}
        {!openError && !opening && isError ? (
          <div
            className="mt-4 flex items-center justify-between gap-3 rounded-lg border border-app-border bg-app-surface-soft px-3 py-2.5 text-xs text-app-danger"
            role="alert"
          >
            <p className="min-w-0 flex-1">
              {t(chatMessages.repliesLoadFailed)}
            </p>
            {onRetry ? (
              <Button onClick={onRetry} size="compact" tone="secondary">
                {t(commonMessages.retry)}
              </Button>
            ) : null}
          </div>
        ) : null}
        {replies.length || hasPending ? (
          <div className="my-4 flex items-center gap-2 text-[12px] text-app-subtle">
            <span className="h-px flex-1 bg-app-border" />
            {t(chatMessages.replies)}
            <span className="h-px flex-1 bg-app-border" />
          </div>
        ) : null}
        {canLoadEarlier ? (
          <div className="mb-3 text-center">
            <Button loading={loadingEarlier} onClick={onLoadEarlier}>
              {t(chatMessages.loadEarlierReplies)}
            </Button>
          </div>
        ) : null}
        <div className="space-y-1">
          {replies.map((message, index) => {
            if (answerReceiptAt.covered.has(index)) return null;
            const leadingNotices = anchoredTerminalRuns.beforeBlock.get(index);
            const hasLeadingNotices = Boolean(leadingNotices?.length);
            const previous = replies[index - 1];
            const startsConversation = messageStartsConversation(
              message,
              previous,
            );
            const receiptRun = answerReceiptAt.starts.get(index);
            if (receiptRun) {
              return (
                <Fragment key={message.id}>
                  {renderTerminalNoticeSlot(leadingNotices)}
                  {startsConversation ? (
                    <ConversationTime at={message.created_at} />
                  ) : null}
                  <DecisionAnswerReceiptBubble receipt={receiptRun.receipt} />
                </Fragment>
              );
            }
            return (
              <Fragment key={message.id}>
                {renderTerminalNoticeSlot(leadingNotices)}
                {startsConversation ? (
                  <ConversationTime at={message.created_at} />
                ) : null}
                {renderMessage(
                  message,
                  hasLeadingNotices ||
                    startsConversation ||
                    previous?.author.id !== message.author.id ||
                    isRoomNotice(previous),
                  true,
                )}
              </Fragment>
            );
          })}
          {renderPendingMessage
            ? pendingAnchors.map((pending, index) => {
                const leadingNotices = anchoredTerminalRuns.beforePending.get(
                  pending.clientId,
                );
                return (
                  <Fragment key={pending.clientId}>
                    {renderTerminalNoticeSlot(leadingNotices)}
                    {renderPendingMessage(
                      pending.clientId,
                      index,
                      Boolean(leadingNotices?.length),
                    )}
                  </Fragment>
                );
              })
            : null}
          {renderTerminalNoticeSlot(anchoredTerminalRuns.trailing)}
          {children}
        </div>
      </div>
      {timeline.awayFromLatest ? (
        <JumpToLatestButton
          agentWorking={agentWorking}
          onClick={timeline.scrollToLatest}
        />
      ) : null}
    </div>
  );
}

function ConversationTime({ at }: { at: string }) {
  const translation = useTranslation();
  return (
    <div className="room-conversation-time text-center text-xs text-app-subtle">
      <time dateTime={at}>{formatMessageTime(at, translation)}</time>
    </div>
  );
}
