import { Cancel01Icon, TextQuoteIcon } from "@hugeicons/core-free-icons";
import { useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { findEveryoneMentionMatchesInPlainText } from "@/features/teamhub/everyone-mention";
import {
  findTeamHubMessageTokenMatches,
  teamHubActorMentionTokens,
} from "@/features/teamhub/teamhub-message-content";
import type {
  TeamHubActorRef,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import type { RoomBlockQuote } from "../room-drafts";
import { chatMessages as m } from "./chat.messages";
import { quotedBlockText, sourceBlock } from "./quote-reply";
import {
  messageLengthError,
  TEAMHUB_MESSAGE_MAX_LENGTH,
  type ComposerDraft,
} from "./use-composer-draft";

export interface BlockQuoteOptions {
  initial?: RoomBlockQuote;
  messages: readonly TeamHubMessage[];
  onChange: (quote?: RoomBlockQuote) => void;
  onJump: (messageId: string) => boolean;
}

function bodyWithQuote(quote: RoomBlockQuote, body: string) {
  return [quotedBlockText(quote), body].filter(Boolean).join("\n\n");
}

export function useComposerBlockQuote({
  options,
  draft,
  disabled,
  conflict,
  stagedSourceId,
  directAgent,
}: {
  options?: BlockQuoteOptions;
  draft: ComposerDraft;
  disabled: boolean;
  conflict: boolean;
  stagedSourceId?: string;
  directAgent?: TeamHubActorRef;
}) {
  const t = useT();
  const [quote, setQuote] = useState(options?.initial);
  const current = useRef(quote);
  const { setMessageError } = draft;

  function available(value: RoomBlockQuote) {
    const message = options?.messages.find(
      (item) => item.id === value.messageId,
    );
    const source = message && sourceBlock(message, value.start);
    return source?.kind === value.kind && source.markdown === value.markdown;
  }

  function validate(next: RoomBlockQuote) {
    if (!options || disabled || draft.submitting) {
      setMessageError(t(m.quoteNotReady));
      return false;
    }
    if (conflict || stagedSourceId === next.messageId) {
      setMessageError(t(m.quoteConflict));
      return false;
    }
    if (!available(next)) {
      setMessageError(t(m.quoteUnavailable));
      return false;
    }
    const refs = draft.currentReferences;
    const peer = directAgent
      ? teamHubActorMentionTokens(directAgent, refs.mentionTokens)
      : [];
    const text = quotedBlockText(next);
    if (
      bodyWithQuote(next, draft.bodyRef.current).length +
        (peer[0] ? peer[0].length + 1 : 0) >
      TEAMHUB_MESSAGE_MAX_LENGTH
    ) {
      setMessageError(messageLengthError());
      return false;
    }
    // A quoted token must never acquire a mention, document grant or skill
    // by matching an existing structured reference in the written draft.
    const tokens = [
      ...peer,
      ...refs.mentions.flatMap((actor) =>
        teamHubActorMentionTokens(actor, refs.mentionTokens),
      ),
      ...refs.documentReferences.map((ref) => ref.token),
      ...refs.skillReferences.map((ref) => ref.token),
    ];
    if (
      findEveryoneMentionMatchesInPlainText(text).length ||
      findTeamHubMessageTokenMatches(text, tokens).length
    ) {
      setMessageError(t(m.quoteReference));
      return false;
    }
    return true;
  }

  function change(next?: RoomBlockQuote) {
    current.current = next;
    setQuote(next);
    options?.onChange(next);
    setMessageError(null);
    draft.textareaRef.current?.focus({ preventScroll: true });
  }

  return {
    bodyWithQuote,
    quote,
    unavailable: Boolean(quote && !available(quote)),
    validate,
    stage(next: RoomBlockQuote) {
      if (current.current) setMessageError(t(m.quoteConflict));
      else if (validate(next)) change(next);
    },
    remove() {
      if (current.current) change();
    },
    jump() {
      if (!quote || !available(quote) || !options?.onJump(quote.messageId))
        setMessageError(t(m.quoteUnavailable));
    },
  };
}

export type ComposerBlockQuote = ReturnType<typeof useComposerBlockQuote>;

export function BlockQuotePreview({
  quote,
  disabled,
  unavailable,
  jump,
  remove,
}: ComposerBlockQuote & { disabled: boolean }) {
  const t = useT();
  if (!quote) return null;
  const label = t(
    quote.kind === "table"
      ? m.quoteTablePreview
      : quote.kind === "diagram"
        ? m.quoteDiagramPreview
        : m.quoteCodePreview,
  );
  return (
    <div className="mx-2 mb-1 min-w-0 rounded-lg border border-app-border bg-app-surface-soft px-3 py-1.5 text-xs text-app-ink">
      <div className="flex items-center gap-2">
        <Icon icon={TextQuoteIcon} size={14} />
        <span className="min-w-0 flex-1 truncate font-medium" role="status">
          {label}
        </span>
        <button
          type="button"
          className="rounded px-1 py-1 text-app-muted hover:text-app-ink focus-visible:outline-app-focus"
          onClick={jump}
        >
          {t(m.quoteSource)}
        </button>
        <button
          type="button"
          className="rounded p-1 text-app-muted hover:text-app-ink focus-visible:outline-app-focus"
          disabled={disabled}
          onClick={remove}
          aria-label={t(m.quoteRemove)}
          title={t(m.quoteRemove)}
        >
          <Icon icon={Cancel01Icon} size={15} />
        </button>
      </div>
      <textarea
        aria-label={label}
        className="block w-full resize-none overflow-auto bg-transparent font-mono leading-5 focus-visible:outline-app-focus"
        readOnly
        rows={Math.min(4, quote.markdown.split("\n").length)}
        value={quote.markdown}
        wrap="off"
      />
      {unavailable && (
        <p role="alert" className="text-app-danger">
          {t(m.quoteUnavailable)}
        </p>
      )}
    </div>
  );
}
