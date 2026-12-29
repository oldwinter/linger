import { useLayoutEffect, useRef, useState } from "react";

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
import {
  quotedBlockText,
  sourceBlock,
  type StagedQuoteReply,
} from "./quote-reply";
import {
  messageLengthError,
  TEAMHUB_MESSAGE_MAX_LENGTH,
  type ComposerDraft,
} from "./use-composer-draft";

export interface ComposerQuoteReplyInput {
  draft: ComposerDraft;
}

/**
 * Stages a quoted reply at the head of the composer text. The quote is draft
 * text, so it saves, sends, and clears with the draft; only the strip that
 * names it lives here.
 */
export function useComposerQuoteReply({
  draft: { body, bodyRef, pendingCaretRef, updateBody },
}: ComposerQuoteReplyInput) {
  const [staged, setStaged] = useState<StagedQuoteReply | null>(null);
  // Sending clears the body, and an edited quote no longer heads it; either
  // way a strip over text that is gone would name a quote the person cannot
  // see.
  const stagedQuoteReply =
    staged && bodyHeadsQuote(body, staged.quote) ? staged : null;

  function stageQuoteReply(next: StagedQuoteReply) {
    const rest = withoutStagedQuote(bodyRef.current, stagedQuoteReply?.quote);
    pendingCaretRef.current = next.quote.length + 2;
    setStaged(next);
    updateBody(`${next.quote}\n\n${rest}`);
  }

  function dismissQuoteReply() {
    if (!stagedQuoteReply) return;
    const rest = withoutStagedQuote(bodyRef.current, stagedQuoteReply.quote);
    pendingCaretRef.current = rest.length;
    setStaged(null);
    updateBody(rest);
  }

  return { dismissQuoteReply, stageQuoteReply, stagedQuoteReply };
}

export type ComposerQuoteReply = ReturnType<typeof useComposerQuoteReply>;

function bodyHeadsQuote(body: string, quote: string) {
  return body === quote || body.startsWith(`${quote}\n`);
}

/** The text under a staged quote, with the quote block itself removed. Text
 * the person wrote outside the quote stays. */
function withoutStagedQuote(body: string, quote: string | undefined) {
  if (quote === undefined) return body;
  if (body.startsWith(`${quote}\n\n`)) return body.slice(quote.length + 2);
  if (body === quote) return "";
  return body;
}

export interface BlockQuoteOptions {
  expiredId?: string;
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
  const [jumpFailed, setJumpFailed] = useState(false);
  const current = useRef(quote);
  const { setMessageError } = draft;

  const expiredId = options?.expiredId;
  useLayoutEffect(() => {
    if (expiredId && current.current?.messageId === expiredId) {
      current.current = undefined;
      setQuote(undefined);
    }
  }, [expiredId]);

  function available(value: RoomBlockQuote) {
    const message = options?.messages.find(
      (item) => item.id === value.messageId,
    );
    const source = message && sourceBlock(message, value.start);
    return source?.kind === value.kind && source.markdown === value.markdown;
  }

  const sourceUnavailable = Boolean(quote && !available(quote));
  if (jumpFailed && sourceUnavailable) setJumpFailed(false);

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
      // A staged quote already owns the reactive source alert in its preview.
      if (!current.current) setMessageError(t(m.quoteUnavailable));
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
    setJumpFailed(false);
    options?.onChange(next);
    setMessageError(null);
  }

  return {
    bodyWithQuote,
    quote,
    unavailable: sourceUnavailable || jumpFailed,
    validate,
    stage(next: RoomBlockQuote) {
      if (current.current) setMessageError(t(m.quoteConflict));
      else if (validate(next)) {
        change(next);
        (draft.sheetTextareaRef.current ?? draft.textareaRef.current)?.focus({
          preventScroll: true,
        });
      }
    },
    remove() {
      if (!current.current || disabled || draft.submitting) return;
      change();
      (draft.sheetTextareaRef.current ?? draft.textareaRef.current)?.focus({
        preventScroll: true,
      });
    },
    clear() {
      if (current.current) change();
    },
    jump() {
      setJumpFailed(
        Boolean(quote && available(quote) && !options?.onJump(quote.messageId)),
      );
    },
  };
}

export type ComposerBlockQuote = ReturnType<typeof useComposerBlockQuote>;
