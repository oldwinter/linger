import {
  Fragment,
  useMemo,
  type PropsWithChildren,
  type ReactNode,
} from "react";

import { Button } from "@/components/ui/button";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT, useTranslation } from "@/i18n/use-translation";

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
import type { useRoomTimelineScroll } from "./use-room-timeline-scroll";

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
  renderMessage,
  replies,
  rootMessage,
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
  renderMessage: (
    message: TeamHubMessage,
    showAuthor: boolean,
    reply: boolean,
  ) => ReactNode;
  replies: TeamHubMessage[];
  rootMessage: TeamHubMessage;
  timeline: ReturnType<typeof useRoomTimelineScroll>;
}>) {
  const t = useT();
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
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        aria-busy={opening || undefined}
        aria-label={t(chatMessages.threadTimeline)}
        data-voice-scroll="thread"
        className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto px-3 pt-3 pb-10 [overflow-anchor:none]"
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
            const previous = replies[index - 1];
            const startsConversation = messageStartsConversation(
              message,
              previous,
            );
            const receiptRun = answerReceiptAt.starts.get(index);
            if (receiptRun) {
              return (
                <Fragment key={message.id}>
                  {startsConversation ? (
                    <ConversationTime at={message.created_at} />
                  ) : null}
                  <DecisionAnswerReceiptBubble receipt={receiptRun.receipt} />
                </Fragment>
              );
            }
            return (
              <Fragment key={message.id}>
                {startsConversation ? (
                  <ConversationTime at={message.created_at} />
                ) : null}
                {renderMessage(
                  message,
                  startsConversation ||
                    previous?.author.id !== message.author.id ||
                    isRoomNotice(previous),
                  true,
                )}
              </Fragment>
            );
          })}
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
