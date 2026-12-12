import { AtIcon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { AgentHostTag } from "../agent-computer-badge";
import type { AgentComputerIdentity } from "../agent-computer-identity";

import { chatMessages } from "./chat.messages";

export function MessageAuthorHeader({
  author,
  authorComputerIdentity,
  authorName,
  canMentionAuthor,
  isAgent,
  isAuthorMember,
  onMentionAuthor,
}: {
  author: TeamHubActorRef;
  authorComputerIdentity?: AgentComputerIdentity;
  authorName: string;
  canMentionAuthor: boolean;
  isAgent: boolean;
  isAuthorMember: boolean;
  onMentionAuthor?: (author: TeamHubActorRef) => void;
}) {
  const t = useT();
  return (
    <div className="room-message-header flex min-w-0 items-center gap-2">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <button
          className="room-message-author actor-profile-inline-trigger inline-flex max-w-full items-center truncate rounded text-sm leading-5 text-app-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
          disabled={!onMentionAuthor || !canMentionAuthor}
          onClick={() => onMentionAuthor?.(author)}
          title={
            !onMentionAuthor
              ? undefined
              : canMentionAuthor
                ? t(chatMessages.mentionAuthor, { name: authorName })
                : isAuthorMember
                  ? t(chatMessages.authorUnavailable, { name: authorName })
                  : t(chatMessages.authorNotInRoom, { name: authorName })
          }
          type="button"
        >
          {onMentionAuthor && canMentionAuthor ? (
            <Icon
              className="room-message-mention-icon shrink-0"
              icon={AtIcon}
              size={14}
            />
          ) : null}
          <span className="truncate">{authorName}</span>
        </button>
        {isAgent && authorComputerIdentity ? (
          <AgentHostTag identity={authorComputerIdentity} showLocalName />
        ) : null}
      </div>
    </div>
  );
}
