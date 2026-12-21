import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { knownRoomMessageCard } from "../../cards/room-message-card";
import { settledCardNotice } from "../../cards/settled-card-notice";
import { SettledCardNotice } from "../../chat/decision-answer-receipt-bubble";
import { MessageMarkdown } from "../../chat/message-markdown";
import { ActorAvatar } from "../../members/actor-avatar";
import { formatCompactRelativeTime } from "../../task-sidebar/agent-task-sidebar/agent-task-sidebar-model";

export interface PopoverMessageTimelineProps {
  readonly currentActorId?: string;
  readonly emptyLabel?: string;
  readonly highlightMessageId?: string;
  readonly messages: readonly TeamHubMessage[];
  readonly nowMs: number;
  readonly tenantId: string;
}

/**
 * Compact scrollable conversation excerpt rendered inside the Activity Popover.
 * Reuses MessageMarkdown and SettledCardNotice so Markdown, mentions, code
 * blocks, and answered decision receipts match the main chat faithfully.
 */
export function PopoverMessageTimeline({
  currentActorId,
  emptyLabel,
  highlightMessageId,
  messages,
  nowMs,
  tenantId,
}: PopoverMessageTimelineProps) {
  const { language } = useTranslation();
  const locale = formatLocale(language);

  if (messages.length === 0) {
    return emptyLabel ? (
      <p className="rounded-lg border border-dashed border-border/75 px-3 py-2.5 text-xs text-muted-foreground">
        {emptyLabel}
      </p>
    ) : null;
  }

  return (
    <ul className="flex flex-col gap-2">
      {messages.map((message) => {
        const card = knownRoomMessageCard(message.card);
        const settledNotice = card
          ? settledCardNotice(card, currentActorId)
          : null;
        if (settledNotice) {
          return (
            <li key={message.id}>
              <SettledCardNotice
                message={message}
                notice={settledNotice}
                tenantId={tenantId}
              />
            </li>
          );
        }

        const body = message.raw_message?.trim() ?? "";
        const hasAttachments = (message.attachments?.length ?? 0) > 0;
        if (!body && !hasAttachments) {
          return null;
        }

        const isOwn =
          Boolean(currentActorId) && message.author?.id === currentActorId;
        const isHighlighted =
          Boolean(highlightMessageId) && message.id === highlightMessageId;
        const authorKind = message.author?.kind === "agent" ? "agent" : "human";
        const authorName = message.author?.display_name ?? "";

        return (
          <li
            className={cn(
              "rounded-xl border px-3 py-2 text-xs transition-colors",
              isHighlighted
                ? "border-ring/50 bg-app-surface-soft/85 ring-1 ring-ring/20"
                : isOwn
                  ? "border-border/70 bg-app-surface-soft/70"
                  : "border-border/75 bg-card/90",
            )}
            data-highlighted={isHighlighted ? "true" : undefined}
            data-testid={`activity-popover-msg-${message.id}`}
            key={message.id}
          >
            <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
              <div className="flex min-w-0 items-center gap-1.5">
                {message.author ? (
                  <ActorAvatar
                    actorId={message.author.id}
                    kind={authorKind}
                    name={authorName}
                    showTitle={false}
                    size="micro"
                  />
                ) : null}
                <span className="truncate font-medium text-foreground/85">
                  {authorName}
                </span>
              </div>
              <time
                className="shrink-0 tabular-nums"
                dateTime={message.created_at}
              >
                {formatCompactRelativeTime(message.created_at, nowMs, locale)}
              </time>
            </div>

            {body ? (
              <div className="min-w-0 text-[13px] leading-5 text-foreground [overflow-wrap:anywhere]">
                <MessageMarkdown
                  authorKind={authorKind}
                  body={body}
                  readOnlyReferences
                  segments={message.segments}
                />
              </div>
            ) : null}

            {hasAttachments ? (
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {message.attachments?.map((attachment) => (
                  <span
                    className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/75 bg-app-surface-soft px-2 py-0.5 text-[11px] text-muted-foreground"
                    key={attachment.id}
                  >
                    <span className="truncate">{attachment.filename}</span>
                  </span>
                ))}
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
