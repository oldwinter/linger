import { CommentsExtension } from "@blocknote/core/comments";
import { useBlockNoteEditor, useExtension } from "@blocknote/react";
import { useEffect, useRef } from "react";

import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import type { AgentComputerIdentity } from "../agent-computer-identity";
import {
  MessageComposer,
  type MessageComposition,
  type MessageComposerHandle,
} from "../chat/message-composer";

import { commentBodyFromComposition } from "./room-document-comment-body";
import { useDocumentCommentDraft } from "./document-comment-draft-guard";
import { documentCommentsMessages as m } from "./document-comments.messages";

interface DocumentMentionComposerProps {
  ariaLabel?: string;
  autoFocus?: boolean;
  initialMentions?: TeamHubActorRef[];
  initialMentionTokens?: Readonly<Record<string, string>>;
  initialValue?: string;
  mentionComputerIdentities?: ReadonlyMap<string, AgentComputerIdentity>;
  mentionDirectoryError?: boolean;
  mentionDirectoryLoading?: boolean;
  mentionOptions: TeamHubActorRef[];
  onCancel?: () => void;
  placeholder?: string;
  submitLabel?: string;
}

export function RoomDocumentCommentComposer(
  props: DocumentMentionComposerProps,
) {
  const editor = useBlockNoteEditor();
  const comments = useExtension(CommentsExtension);
  return (
    <DocumentMentionMessageComposer
      {...props}
      // eslint-disable-next-line jsx-a11y/no-autofocus -- the field is focused on purpose because the user just opened this dialog or inline editor
      autoFocus
      onSubmit={async (composition) => {
        await comments.createThread({
          initialComment: {
            body: commentBodyFromComposition(composition),
          },
        });
        comments.stopPendingComment();
      }}
      onSubmitted={() => editor.focus()}
    />
  );
}

export function DocumentMentionMessageComposer({
  ariaLabel,
  autoFocus = false,
  initialMentions,
  initialMentionTokens,
  initialValue,
  mentionComputerIdentities,
  mentionDirectoryError = false,
  mentionDirectoryLoading = false,
  mentionOptions,
  onCancel,
  onSubmit,
  onSubmitted,
  placeholder,
  submitLabel,
}: DocumentMentionComposerProps & {
  onSubmit: (composition: MessageComposition) => Promise<void>;
  onSubmitted?: () => void;
}) {
  const t = useT();
  const composerRef = useRef<MessageComposerHandle>(null);
  const pendingSubmission = useRef<Promise<void> | null>(null);
  const draft = useDocumentCommentDraft(initialValue);
  useEffect(() => {
    // Native autofocus runs before the anchored card is positioned and can
    // scroll the shared document container back to the top.
    if (autoFocus) composerRef.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  function submit(composition: MessageComposition) {
    if (pendingSubmission.current) return pendingSubmission.current;
    draft.onSubmittingChange(true);
    const submission = Promise.resolve()
      .then(() => onSubmit(composition))
      .then(() => onSubmitted?.())
      .finally(() => {
        draft.onSubmittingChange(false);
        pendingSubmission.current = null;
      });
    pendingSubmission.current = submission;
    return submission;
  }

  return (
    <div
      aria-busy={mentionDirectoryLoading}
      className="room-document-comment-composer"
    >
      <MessageComposer
        ariaLabel={ariaLabel ?? t(m.newComment)}
        ref={composerRef}
        documentMentionsEnabled={false}
        initialMentions={initialMentions}
        initialMentionTokens={initialMentionTokens}
        initialValue={initialValue}
        mentionComputerIdentities={mentionComputerIdentities}
        mentionOptions={mentionOptions}
        onCancel={onCancel}
        onDraftStateChange={draft.onDraftStateChange}
        submitLabel={submitLabel}
        onSend={submit}
        placeholder={placeholder ?? t(m.addCommentPlaceholderShort)}
      />
      {mentionDirectoryError ? (
        <p className="mt-2 text-xs text-app-danger" role="alert">
          {t(m.mentionDirectoryUnavailable)}
        </p>
      ) : null}
    </div>
  );
}
