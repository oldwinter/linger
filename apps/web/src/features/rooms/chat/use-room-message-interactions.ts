import { useMemo, useRef, useState } from "react";

import type {
  TeamHubActorRef,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";

import {
  readRoomComposerDraft,
  writeRoomComposerDraft,
  type RoomDraftScope,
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
  currentActorId?: string;
  mentionOptions: TeamHubActorRef[];
  roomId: string;
  tenantId: string;
  threadId?: string;
}) {
  const composerRef = useRef<MessageComposerHandle>(null);
  const scopeKey = `${input.accountId ?? ""}\u0000${input.tenantId}\u0000${input.roomId}\u0000${input.threadId ?? ""}`;
  const draftScope = useMemo<RoomDraftScope | undefined>(
    () =>
      input.accountId
        ? {
            accountId: input.accountId,
            roomId: input.roomId,
            tenantId: input.tenantId,
            ...(input.threadId ? { threadId: input.threadId } : {}),
          }
        : undefined,
    [input.accountId, input.roomId, input.tenantId, input.threadId],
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

    function replyToMessage(message: TeamHubMessage) {
      updateContextSelection(() => [message]);
      if (
        input.mentionOptions.some((actor) => actor.id === message.author.id) &&
        message.author.id !== input.currentActorId
      ) {
        composerRef.current?.insertMention(message.author);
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
      mentionAuthor: (actor: TeamHubActorRef) =>
        composerRef.current?.insertMention(actor),
      removeContext: (messageId: string) =>
        updateContextSelection((current) =>
          current.filter((message) => message.id !== messageId),
        ),
      replyToMessage,
      stageQuoteReply: (reply: StagedQuoteReply) =>
        composerRef.current?.stageQuoteReply(reply),
    };
  }, [draftScope, scopeKey, input.currentActorId, input.mentionOptions]);
  return { ...actions, selectedContextMessages };
}
