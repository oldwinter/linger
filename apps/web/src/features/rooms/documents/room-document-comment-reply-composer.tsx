import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import type { AgentComputerIdentity } from "../agent-computer-identity";

import { commentBodyFromComposition } from "./room-document-comment-body";
import { DocumentMentionMessageComposer } from "./room-document-comment-composer";
import type { TeamHubDocumentThreadStore } from "./room-document-comments";
import { documentCommentsMessages as m } from "./document-comments.messages";

export function RoomDocumentCommentReplyComposer({
  mentionComputerIdentities,
  mentionOptions,
  threadId,
  threadStore,
}: {
  mentionComputerIdentities?: ReadonlyMap<string, AgentComputerIdentity>;
  mentionOptions: TeamHubActorRef[];
  threadId: string;
  threadStore: TeamHubDocumentThreadStore;
}) {
  const t = useT();
  return (
    <div className="room-document-comment-reply">
      <DocumentMentionMessageComposer
        ariaLabel={t(m.replyToComment)}
        mentionComputerIdentities={mentionComputerIdentities}
        mentionOptions={mentionOptions}
        onSubmit={async (composition) => {
          await threadStore.addComment({
            comment: { body: commentBodyFromComposition(composition) },
            threadId,
          });
        }}
        placeholder={t(m.replyPlaceholder)}
      />
    </div>
  );
}
