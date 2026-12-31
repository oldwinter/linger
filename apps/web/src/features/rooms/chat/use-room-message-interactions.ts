import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { showToast } from "@/components/ui/toast-store";
import { translate } from "@/i18n/language";
import { chatMessages } from "./chat.messages";

import type {
  TeamHubActorRef,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";

import {
  readRoomComposerDraft,
  writeRoomComposerDraft,
  type RoomDraftScope,
  type RoomBlockQuote,
} from "../room-drafts";
import type { MessageComposerHandle } from "./message-composer";
import type { StagedQuoteReply } from "./quote-reply";

function readPersistedContextMessages(
  scope: RoomDraftScope | undefined,
): TeamHubMessage[] {
  return scope ? (readRoomComposerDraft(scope).contextMessages ?? []) : [];
}

function sameMessageList(
  left: readonly TeamHubMessage[],
  right: readonly TeamHubMessage[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (message, index) =>
        message.id === right[index]?.id &&
        message.raw_message === right[index]?.raw_message,
    )
  );
}

export function useRoomMessageInteractions(input: {
  accountId?: string;
  memoryOnly?: boolean;
  canCompose: boolean;
  currentActorId?: string;
  mentionOptions: TeamHubActorRef[];
  roomId: string;
  tenantId: string;
  threadId?: string;
}) {
  const composerRef = useRef<MessageComposerHandle>(null);
  const pendingMentions = useRef<TeamHubActorRef[]>([]);
  const activeScope = useRef<string | null>(null);
  const { canCompose } = input;
  const scopeKey = `${input.accountId ?? ""}\u0000${input.tenantId}\u0000${input.roomId}\u0000${input.threadId ?? ""}\u0000${input.memoryOnly ? "1" : "0"}`;
  useLayoutEffect(() => {
    activeScope.current = canCompose ? scopeKey : null;
    const pending = pendingMentions.current;
    return () => {
      activeScope.current = null;
      pending.length = 0;
    };
  }, [scopeKey, canCompose]);
  const attachComposer = useCallback((handle: MessageComposerHandle | null) => {
    composerRef.current = handle;
    if (!handle) return;
    // Drain once, even if StrictMode immediately reattaches the same handle.
    for (const actor of pendingMentions.current.splice(0)) {
      handle.insertMention(actor);
    }
  }, []);
  const draftScope = useMemo<RoomDraftScope | undefined>(
    () =>
      input.accountId
        ? {
            accountId: input.accountId,
            memoryOnly: input.memoryOnly,
            roomId: input.roomId,
            tenantId: input.tenantId,
            ...(input.threadId ? { threadId: input.threadId } : {}),
          }
        : undefined,
    [
      input.accountId,
      input.roomId,
      input.tenantId,
      input.threadId,
      input.memoryOnly,
    ],
  );
  const [contextSelection, setContextSelection] = useState<{
    messages: TeamHubMessage[];
    scopeKey: string;
  }>(() => ({
    messages: readPersistedContextMessages(draftScope),
    scopeKey,
  }));
  if (contextSelection.scopeKey !== scopeKey) {
    setContextSelection({
      messages: readPersistedContextMessages(draftScope),
      scopeKey,
    });
  }
  const selectedContextMessages =
    contextSelection.scopeKey === scopeKey
      ? contextSelection.messages
      : readPersistedContextMessages(draftScope);

  const actions = useMemo(() => {
    function updateContextSelection(
      update: (current: TeamHubMessage[]) => TeamHubMessage[],
    ) {
      setContextSelection((current) => {
        // An old send completion must not touch the next Room's draft context.
        if (current.scopeKey !== scopeKey) return current;
        const messages = update(current.messages);
        if (
          messages.length === current.messages.length &&
          messages.every(
            (message, index) => message === current.messages[index],
          )
        ) {
          return current;
        }
        return { messages, scopeKey };
      });
      // Always update only this action's own bound draftScope so a late send
      // completion in Room A cleans Room A's persisted reply quote without ever
      // touching Room B's draft.
      if (draftScope) {
        const stored = readRoomComposerDraft(draftScope);
        const existing = stored.contextMessages ?? [];
        const nextStored = update(existing);
        if (!sameMessageList(nextStored, existing)) {
          writeRoomComposerDraft(draftScope, {
            ...stored,
            contextMessages: nextStored,
          });
        }
      }
    }

    // The timeline can be interactive before the lazy composer mounts.
    function mentionAuthor(actor: TeamHubActorRef) {
      if (!canCompose || activeScope.current !== scopeKey) return;
      if (composerRef.current) composerRef.current.insertMention(actor);
      else pendingMentions.current.push(actor);
    }

    function replyToMessage(message: TeamHubMessage) {
      if (!canCompose || activeScope.current !== scopeKey) return;
      if (draftScope && readRoomComposerDraft(draftScope).blockQuote) {
        showToast({
          message: translate(chatMessages.quoteConflict),
          tone: "danger",
        });
        return;
      }
      updateContextSelection(() => [message]);
      if (
        input.mentionOptions.some((actor) => actor.id === message.author.id) &&
        message.author.id !== input.currentActorId
      ) {
        mentionAuthor(message.author);
      } else {
        composerRef.current?.focus();
      }
    }

    function holdReply(message: TeamHubMessage) {
      updateContextSelection(() => [message]);
    }

    return {
      clearContext: (messageIds?: readonly string[]) =>
        updateContextSelection((current) => {
          if (messageIds === undefined) return [];
          const cleared = new Set(messageIds);
          return current.filter((message) => !cleared.has(message.id));
        }),
      composerRef,
      holdReply,
      mentionAuthor,
      removeContext: (messageId: string) =>
        updateContextSelection((current) =>
          current.filter((message) => message.id !== messageId),
        ),
      replyToMessage,
      stageBlockQuote:
        canCompose && draftScope && !input.threadId
          ? (quote: RoomBlockQuote) => {
              if (activeScope.current !== scopeKey) return;
              const stage = composerRef.current?.stageBlockQuote;
              // Never queue an excerpt for a future composer or account.
              if (stage) stage(quote);
              else
                showToast({
                  message: translate(chatMessages.quoteNotReady),
                  tone: "danger",
                });
            }
          : undefined,
      stageQuoteReply: (reply: StagedQuoteReply) => {
        if (!composerRef.current || activeScope.current !== scopeKey) return;
        const before = draftScope && readRoomComposerDraft(draftScope);
        const prior = before?.inlineQuotes ?? [];
        const previousQuote = prior[0]?.text;
        composerRef.current.stageQuoteReply(
          previousQuote ? { ...reply, previousQuote } : reply,
        );
        if (draftScope && reply.sourceMessageId) {
          const draft = readRoomComposerDraft(draftScope);
          if (draft.blockQuote?.messageId === reply.sourceMessageId) return;
          // updateBody synchronously wrote the replacement text. Keep only
          // its actual prefix chain, including any older, stacked prefixes.
          if (
            draft.body !== reply.quote &&
            !draft.body.startsWith(reply.quote + "\n")
          )
            return;
          writeRoomComposerDraft(draftScope, {
            ...draft,
            inlineQuotes: [
              { messageId: reply.sourceMessageId, text: reply.quote },
              ...prior.slice(1),
            ],
          });
        }
      },
    };
  }, [
    canCompose,
    draftScope,
    scopeKey,
    input.currentActorId,
    input.mentionOptions,
    input.threadId,
  ]);
  return { ...actions, attachComposer, selectedContextMessages };
}
