import { isRecord } from "@linger/service-kit";
import {
  advancePendingCard,
  channelIdempotencyKey,
  matchQuotedRoomMessage,
  type PendingCardState,
} from "@linger/service-kit/channel-bridge";

import type { InboundChannelMessage } from "./adapter.js";
import {
  acknowledgeRunCommandReplay,
  handleRunCommand,
  parseRunCommand,
  type CommandRunner,
  type CommandContext,
} from "./inbound-commands-lingerx.js";
import {
  matchesPendingCardTarget,
  readPendingCardOriginMeta,
  serializeInboundIntents,
  type BoundInboundIntent,
  type BoundReactionInboundIntent,
  type ExpectedPendingCardTarget,
  type PersistedInboundIntentEntry,
} from "./pending-card-codec.js";
import type {
  PendingCardReplyResult,
  QuestionWalRecoveryResult,
} from "./pending-card-reply.js";
import {
  constantTimeStringEqual,
  isValidPayloadDigest,
  parseApprovalReactionEmoji,
  readPendingApprovalReactionMeta,
} from "./reaction-approval-lingerx.js";
import {
  hasRecoverableSentQuestionWal,
  hasUncommittedQuestionDelivery,
  isPendingCardSuperseded,
} from "./supervisor-room-state.js";

const MAX_INBOUND_ATTACHMENTS = 5;
export const MAX_INBOUND_INTENTS = 100;

export interface InboundDeliveryRunner extends CommandRunner {
  readonly handledCardExternalIds: Set<string>;
  cardClaim?: unknown;
  readonly inboundIntents: Map<string, BoundInboundIntent>;
  initialOutboundSynced: boolean;
}

export interface InboundDeliveryContext extends CommandContext {
  readonly resetRunnerForRoomSwitch: (newRoomId: string) => void;
  readonly rememberHandledCard: (externalId: string) => void;
  readonly setTypingBestEffort: (active: boolean) => void;
  readonly tryHandleEmojiReaction?: (
    msg: InboundChannelMessage,
    trimmedText: string,
    boundIntent?: BoundReactionInboundIntent,
    intentSnapshot?: readonly PersistedInboundIntentEntry[],
  ) => Promise<{
    readonly handled: boolean;
    readonly patchPersisted: boolean;
    readonly stopProcessing: boolean;
    readonly staleTarget?: boolean;
  }>;
  readonly reconcilePendingQuestionDelivery?: () => Promise<QuestionWalRecoveryResult>;
  readonly tryHandlePendingCardReply: (
    externalId: string,
    senderExternalId: string,
    trimmedText: string,
    adapterStatePatch: Record<string, unknown> | undefined,
    allowTextDecisionReply: boolean,
    expectedTarget?: ExpectedPendingCardTarget,
  ) => Promise<PendingCardReplyResult>;
}

export function hasPendingOutboundCardSync(
  runner: InboundDeliveryRunner,
): boolean {
  if (runner.pendingCardTransition) {
    return true;
  }
  if (
    runner.outboundProgress &&
    runner.outboundProgress.cardSent &&
    !runner.outboundProgress.cardPersisted
  ) {
    return true;
  }
  return (
    !runner.initialOutboundSynced &&
    Boolean(runner.roomId || runner.pendingCard)
  );
}

function rememberInboundIntent(
  runner: InboundDeliveryRunner,
  externalId: string,
  intent: BoundInboundIntent,
  persisted = false,
): void {
  runner.inboundIntents.delete(externalId);
  runner.inboundIntents.set(externalId, intent);
  if (persisted) {
    runner.persistedInboundIntentIds.add(externalId);
  } else {
    runner.persistedInboundIntentIds.delete(externalId);
  }
  while (runner.inboundIntents.size > MAX_INBOUND_INTENTS) {
    const oldest = runner.inboundIntents.keys().next().value;
    if (oldest === undefined) break;
    runner.inboundIntents.delete(oldest);
    runner.persistedInboundIntentIds.delete(oldest);
  }
}

async function persistInboundIntent(
  runner: InboundDeliveryRunner,
  ctx: InboundDeliveryContext,
  externalId: string,
  intent: BoundInboundIntent,
): Promise<ReturnType<typeof serializeInboundIntents>> {
  rememberInboundIntent(runner, externalId, intent, false);
  const intentSnapshot = serializeInboundIntents(runner.inboundIntents);
  // Persist intent binding before executing any decision. Never ignore
  // persistence failures: throw a retryable error so the adapter retains its
  // offset and never proceeds into approval or chat without durable intent.
  const saved = await ctx.teamHub.reportStatus(runner.bindingId, {
    adapter_state_patch: { inbound_intents: intentSnapshot },
  });
  if (!saved) {
    throw new Error("Could not persist inbound intent binding");
  }
  runner.persistedInboundIntentIds.add(externalId);
  return intentSnapshot;
}

function inboundPredatesActiveCard(
  activeCard: PendingCardState,
  msg: InboundChannelMessage,
): boolean {
  if (activeCard.promptedAtMs === undefined) {
    return false;
  }
  if (msg.providerTimestampMs !== undefined) {
    // Telegram message dates only have 1-second resolution; reject plain-text
    // decision/reaction replies whose second is earlier than or equal to the
    // card's prompted second because they cannot be proven strictly newer.
    return (
      Math.floor(msg.providerTimestampMs / 1000) <=
      Math.floor(activeCard.promptedAtMs / 1000)
    );
  }
  return msg.receivedAtMs < activeCard.promptedAtMs;
}

function matchesBoundReactionIntent(
  runner: InboundDeliveryRunner,
  externalId: string,
  intent: BoundReactionInboundIntent,
): boolean {
  if (intent.sourceExternalId !== externalId) return false;
  const card = runner.pendingCard;
  if (!card || card.kind !== "approval") return false;
  if (isPendingCardSuperseded(runner, card)) return false;
  if (
    card.decisionId !== intent.decisionId ||
    card.decisionId !== intent.cardId
  ) {
    return false;
  }
  if (card.version !== intent.version) return false;
  const cardOrigin = readPendingCardOriginMeta(card);
  const activeRoomId = cardOrigin.roomId ?? runner.roomId;
  if (
    intent.roomId !== undefined &&
    activeRoomId !== undefined &&
    activeRoomId !== intent.roomId
  ) {
    return false;
  }
  if (
    intent.roomEpoch !== undefined &&
    runner.outboundRoomEpoch !== undefined &&
    runner.outboundRoomEpoch !== intent.roomEpoch
  ) {
    return false;
  }
  const activeDigest = readPendingApprovalReactionMeta(card).payloadDigest;
  if (intent.digest !== undefined) {
    if (
      !activeDigest ||
      !constantTimeStringEqual(intent.digest, activeDigest)
    ) {
      return false;
    }
  } else if (activeDigest !== undefined) {
    return false;
  }
  return true;
}

async function rejectStaleBoundReactionInbound(
  runner: InboundDeliveryRunner,
  ctx: InboundDeliveryContext,
  msg: InboundChannelMessage,
  intent: BoundReactionInboundIntent,
): Promise<boolean> {
  const activeCard = runner.pendingCard;
  ctx.logger.log("warn", "channels.inbound_stale_reaction_replay_rejected", {
    binding_id: runner.bindingId,
    external_id: msg.externalId,
    bound_decision_id: intent.decisionId,
    bound_version: intent.version,
    ...(intent.roomId ? { bound_room_id: intent.roomId } : {}),
    ...(intent.roomEpoch !== undefined
      ? { bound_room_epoch: intent.roomEpoch }
      : {}),
    ...(activeCard ? { active_decision_id: activeCard.decisionId } : {}),
  });
  const rejectPatch = {
    ...msg.adapterStatePatch,
    inbound_intents: serializeInboundIntents(runner.inboundIntents),
  };
  const saved = await ctx.teamHub.reportStatus(runner.bindingId, {
    adapter_state_patch: rejectPatch,
  });
  if (!saved) {
    throw new Error("Could not persist stale inbound reaction rejection");
  }
  runner.persistedInboundIntentIds.add(msg.externalId);
  ctx.rememberHandledCard(msg.externalId);
  return true;
}

async function rejectStaleBoundCardInbound(
  runner: InboundDeliveryRunner,
  ctx: InboundDeliveryContext,
  msg: InboundChannelMessage,
  intent: Extract<BoundInboundIntent, { readonly kind: "card" }>,
): Promise<boolean> {
  const activeCard = runner.pendingCard;
  ctx.logger.log("warn", "channels.inbound_stale_card_replay_rejected", {
    binding_id: runner.bindingId,
    external_id: msg.externalId,
    bound_decision_id: intent.decisionId,
    ...(activeCard ? { active_decision_id: activeCard.decisionId } : {}),
  });
  const rejectPatch = {
    ...msg.adapterStatePatch,
    inbound_intents: serializeInboundIntents(runner.inboundIntents),
  };
  const saved = await ctx.teamHub.reportStatus(runner.bindingId, {
    adapter_state_patch: rejectPatch,
  });
  if (!saved) {
    throw new Error("Could not persist stale inbound card rejection");
  }
  runner.persistedInboundIntentIds.add(msg.externalId);
  ctx.rememberHandledCard(msg.externalId);
  await ctx.sendNotice(
    "That prompt was already answered or changed in Linger.",
  );
  return true;
}

/**
 * Handles one inbound IM channel message with cold-start outbound catch-up
 * gating, durable intent binding, pending card dispatch, attachment uploads,
 * quote resolution, and TeamHub room ingestion.
 */
export async function handleInboundChannelMessage(
  runner: InboundDeliveryRunner,
  msg: InboundChannelMessage,
  ctx: InboundDeliveryContext,
): Promise<boolean> {
  const acknowledgeSkipped = (
    patch: Record<string, unknown> | undefined,
  ): Promise<boolean> | false => {
    if (typeof patch?.cursor !== "string") return false;
    return ctx.teamHub.reportStatus(runner.bindingId, {
      adapter_state_patch: patch,
    });
  };
  const claim = runner.cardClaim;
  const replay = isRecord(claim) && claim.external_id === msg.externalId;
  if (
    runner.handledCardExternalIds.has(msg.externalId) ||
    (replay &&
      (!runner.pendingCard ||
        claim.decision_id !== runner.pendingCard.decisionId ||
        claim.version !== runner.pendingCard.version))
  ) {
    ctx.rememberHandledCard(msg.externalId);
    return acknowledgeSkipped({
      ...msg.adapterStatePatch,
      handled_card_ids: [...runner.handledCardExternalIds],
    });
  }
  const bound = runner.inboundIntents.get(msg.externalId);
  if (bound?.kind === "command")
    return acknowledgeRunCommandReplay(runner, msg, ctx);
  if (runner.pendingCommandIds?.has(msg.externalId)) return false;
  if (!bound) {
    const command = parseRunCommand(msg, runner);
    if (command) {
      return handleRunCommand(runner, msg, ctx, command, async (cursor) => {
        // Stage the bounded snapshot without evicting a committed entry on failure.
        const intent = { kind: "command" } as const;
        const entries = serializeInboundIntents(runner.inboundIntents);
        entries.push({ externalId: msg.externalId, intent });
        const saved = await ctx.teamHub.reportStatus(runner.bindingId, {
          touch_inbound: true,
          adapter_state_patch: {
            ...cursor,
            inbound_intents: entries.slice(-MAX_INBOUND_INTENTS),
          },
        });
        if (saved) rememberInboundIntent(runner, msg.externalId, intent, true);
        return saved;
      });
    }
  }
  // P1-1: Commit any already-sent next question step from WAL BEFORE evaluating
  // new plain-text input so a failed final write on Q1 -> Q2 can never mis-bind
  // Q2's text reply as an overwrite of Q1's answer.
  if (
    ctx.reconcilePendingQuestionDelivery &&
    hasRecoverableSentQuestionWal(runner)
  ) {
    const walRecovery = await ctx.reconcilePendingQuestionDelivery();
    if (walRecovery === "error") {
      throw new Error(
        "Deferring inbound message until pending question step commits",
      );
    }
    if (runner.handledCardExternalIds.has(msg.externalId)) {
      return false;
    }
  }
  const trimmedText = msg.text.trim();
  const hasAttachments = Boolean(msg.attachments && msg.attachments.length > 0);
  const hasQuote = Boolean(
    msg.hasQuoteReference ||
    msg.replyToExternalId?.trim() ||
    (msg.contextMessageIds && msg.contextMessageIds.length > 0) ||
    msg.quotedText?.trim(),
  );
  const allowTextDecision =
    msg.allowTextDecisionReply !== false &&
    !msg.hasMedia &&
    !hasAttachments &&
    !hasQuote;

  if (
    trimmedText.length > 0 &&
    allowTextDecision &&
    hasUncommittedQuestionDelivery(runner) &&
    runner.pendingQuestionDelivery?.phase === "sent_question" &&
    runner.pendingQuestionDelivery.sourceExternalId !== msg.externalId
  ) {
    throw new Error(
      "Deferring plain-text reply while prior question step commit is pending",
    );
  }

  // Cold-start & WAL transition guard: never evaluate untargeted plain-text
  // replies (e.g. "1") as decision approvals before the first outbound catch-up
  // finishes and all pending_card_transition / card backfill writes are settled.
  const existingBeforeSync = runner.inboundIntents.get(msg.externalId);
  const needsOutboundSyncBeforeTextDecision =
    trimmedText.length > 0 &&
    allowTextDecision &&
    existingBeforeSync?.kind !== "chat" &&
    hasPendingOutboundCardSync(runner);
  if (needsOutboundSyncBeforeTextDecision) {
    await ctx.drainOutbound();
    if (
      !runner.isActive?.() ||
      runner.controller.signal.aborted ||
      hasPendingOutboundCardSync(runner)
    ) {
      ctx.logger.log(
        "warn",
        "channels.inbound_deferred_pending_outbound_sync",
        {
          binding_id: runner.bindingId,
          external_id: msg.externalId,
          initial_outbound_synced: runner.initialOutboundSynced,
          ...(runner.pendingCardTransition
            ? {
                pending_transition_decision_id:
                  runner.pendingCardTransition.decisionId,
                pending_transition_seq: runner.pendingCardTransition.roomSeq,
              }
            : {}),
        },
      );
      throw new Error(
        "Deferring plain-text message until outbound card state catches up",
      );
    }
  }

  // Bind each inbound externalId on first evaluation to either its exact
  // target decision card (decisionId, version, cardKind, stepIndex), its exact
  // reaction approval anchor (cardId, version, digest, roomId, roomEpoch), or
  // normal chat intent so timed-out replays can never mis-approve a newer
  // permission card that arrived while the old update was pending retry.
  const existingIntent = runner.inboundIntents.get(msg.externalId);
  if (existingIntent) {
    if (existingIntent.kind === "reaction") {
      if (!matchesBoundReactionIntent(runner, msg.externalId, existingIntent)) {
        return rejectStaleBoundReactionInbound(
          runner,
          ctx,
          msg,
          existingIntent,
        );
      }
      let intentSnapshot = serializeInboundIntents(runner.inboundIntents);
      if (!runner.persistedInboundIntentIds.has(msg.externalId)) {
        intentSnapshot = await persistInboundIntent(
          runner,
          ctx,
          msg.externalId,
          existingIntent,
        );
        if (
          !matchesBoundReactionIntent(runner, msg.externalId, existingIntent)
        ) {
          return rejectStaleBoundReactionInbound(
            runner,
            ctx,
            msg,
            existingIntent,
          );
        }
      }
      if (!ctx.tryHandleEmojiReaction) {
        return rejectStaleBoundReactionInbound(
          runner,
          ctx,
          msg,
          existingIntent,
        );
      }
      const reactionResult = await ctx.tryHandleEmojiReaction(
        msg,
        trimmedText,
        existingIntent,
        intentSnapshot,
      );
      if (reactionResult.staleTarget) {
        return rejectStaleBoundReactionInbound(
          runner,
          ctx,
          msg,
          existingIntent,
        );
      }
      if (reactionResult.handled) {
        ctx.rememberHandledCard(msg.externalId);
        return reactionResult.patchPersisted;
      }
      if (reactionResult.stopProcessing) return false;
      return rejectStaleBoundReactionInbound(runner, ctx, msg, existingIntent);
    }
    if (existingIntent.kind === "card") {
      if (
        !matchesPendingCardTarget(runner.pendingCard, existingIntent) ||
        isPendingCardSuperseded(runner, runner.pendingCard)
      ) {
        return rejectStaleBoundCardInbound(runner, ctx, msg, existingIntent);
      }
      let intentSnapshot = serializeInboundIntents(runner.inboundIntents);
      if (!runner.persistedInboundIntentIds.has(msg.externalId)) {
        intentSnapshot = await persistInboundIntent(
          runner,
          ctx,
          msg.externalId,
          existingIntent,
        );
        if (
          !matchesPendingCardTarget(runner.pendingCard, existingIntent) ||
          isPendingCardSuperseded(runner, runner.pendingCard)
        ) {
          return rejectStaleBoundCardInbound(runner, ctx, msg, existingIntent);
        }
      }
      const cardResult = await ctx.tryHandlePendingCardReply(
        msg.externalId,
        msg.senderExternalId,
        trimmedText,
        {
          ...msg.adapterStatePatch,
          inbound_intents: intentSnapshot,
        },
        true,
        existingIntent,
      );
      if (!cardResult.handled && cardResult.outcomeKind === "stale") {
        return rejectStaleBoundCardInbound(runner, ctx, msg, existingIntent);
      }
      if (cardResult.handled) {
        return (
          cardResult.patchPersisted || acknowledgeSkipped(msg.adapterStatePatch)
        );
      }
      // If a stale question card turned out to be closed/conflicted for free-form text,
      // update intent to chat before falling through.
      rememberInboundIntent(runner, msg.externalId, { kind: "chat" }, false);
    }
  } else if (
    trimmedText &&
    allowTextDecision &&
    runner.pendingCard &&
    !isPendingCardSuperseded(runner, runner.pendingCard)
  ) {
    const activeCard = runner.pendingCard;
    if (inboundPredatesActiveCard(activeCard, msg)) {
      ctx.logger.log("warn", "channels.inbound_predates_active_card", {
        binding_id: runner.bindingId,
        external_id: msg.externalId,
        active_decision_id: activeCard.decisionId,
        ...(msg.providerTimestampMs !== undefined
          ? { provider_timestamp_ms: msg.providerTimestampMs }
          : { received_at_ms: msg.receivedAtMs }),
        prompted_at_ms: activeCard.promptedAtMs,
      });
      rememberInboundIntent(runner, msg.externalId, { kind: "chat" }, false);
    } else {
      const reactionDecision =
        activeCard.kind === "approval" && ctx.tryHandleEmojiReaction
          ? parseApprovalReactionEmoji(trimmedText, { allowShortcodes: false })
          : undefined;
      if (
        activeCard.kind === "approval" &&
        reactionDecision !== undefined &&
        ctx.tryHandleEmojiReaction
      ) {
        const ownerId = runner.ownerExternalId?.trim() ?? "";
        const senderId = msg.senderExternalId.trim();
        const ownerMatches = Boolean(
          ownerId && senderId && constantTimeStringEqual(ownerId, senderId),
        );
        const reactionMeta = readPendingApprovalReactionMeta(activeCard);
        const canBindReaction =
          ownerMatches &&
          activeCard.decisionKind !== "cli_action_confirmation" &&
          (reactionDecision === "deny" ||
            isValidPayloadDigest(reactionMeta.payloadDigest));
        if (!canBindReaction) {
          const rejected = await ctx.tryHandleEmojiReaction(msg, trimmedText);
          if (rejected.handled) return rejected.patchPersisted;
          if (rejected.stopProcessing) return false;
        } else {
          const cardOrigin = readPendingCardOriginMeta(activeCard);
          const boundRoomId = cardOrigin.roomId ?? runner.roomId;
          const boundReactionIntent: BoundReactionInboundIntent = {
            kind: "reaction",
            sourceExternalId: msg.externalId,
            cardId: activeCard.decisionId,
            decisionId: activeCard.decisionId,
            version: activeCard.version,
            ...(reactionMeta.payloadDigest
              ? { digest: reactionMeta.payloadDigest }
              : {}),
            decision: reactionDecision,
            ...(boundRoomId ? { roomId: boundRoomId } : {}),
            ...(runner.outboundRoomEpoch !== undefined
              ? { roomEpoch: runner.outboundRoomEpoch }
              : {}),
          };
          const intentSnapshot = await persistInboundIntent(
            runner,
            ctx,
            msg.externalId,
            boundReactionIntent,
          );
          if (
            !matchesBoundReactionIntent(
              runner,
              msg.externalId,
              boundReactionIntent,
            )
          ) {
            return rejectStaleBoundReactionInbound(
              runner,
              ctx,
              msg,
              boundReactionIntent,
            );
          }
          const reactionResult = await ctx.tryHandleEmojiReaction(
            msg,
            trimmedText,
            boundReactionIntent,
            intentSnapshot,
          );
          if (reactionResult.staleTarget) {
            return rejectStaleBoundReactionInbound(
              runner,
              ctx,
              msg,
              boundReactionIntent,
            );
          }
          if (reactionResult.handled) {
            ctx.rememberHandledCard(msg.externalId);
            return reactionResult.patchPersisted;
          }
          if (reactionResult.stopProcessing) return false;
        }
        rememberInboundIntent(runner, msg.externalId, { kind: "chat" }, false);
      } else {
        const previewStep = advancePendingCard(
          activeCard,
          trimmedText,
          undefined,
          { allowTextDecisionReply: true },
        );
        if (previewStep.action !== "passthrough") {
          const boundIntent: Extract<
            BoundInboundIntent,
            { readonly kind: "card" }
          > = {
            kind: "card",
            decisionId: activeCard.decisionId,
            version: activeCard.version,
            cardKind: activeCard.kind,
            ...(activeCard.kind === "question"
              ? { stepIndex: activeCard.currentIndex }
              : {}),
          };
          const intentSnapshot = await persistInboundIntent(
            runner,
            ctx,
            msg.externalId,
            boundIntent,
          );
          // Re-verify active card AFTER awaiting persistence so a concurrent
          // outbound card swap during reportStatus can never be mis-approved.
          if (
            !matchesPendingCardTarget(runner.pendingCard, boundIntent) ||
            isPendingCardSuperseded(runner, runner.pendingCard)
          ) {
            return rejectStaleBoundCardInbound(runner, ctx, msg, boundIntent);
          }
          const cardResult = await ctx.tryHandlePendingCardReply(
            msg.externalId,
            msg.senderExternalId,
            trimmedText,
            {
              ...msg.adapterStatePatch,
              inbound_intents: intentSnapshot,
            },
            true,
            boundIntent,
          );
          if (!cardResult.handled && cardResult.outcomeKind === "stale") {
            return rejectStaleBoundCardInbound(runner, ctx, msg, boundIntent);
          }
          if (cardResult.handled) {
            return (
              cardResult.patchPersisted ||
              acknowledgeSkipped(msg.adapterStatePatch)
            );
          }
          rememberInboundIntent(
            runner,
            msg.externalId,
            { kind: "chat" },
            false,
          );
        } else {
          rememberInboundIntent(
            runner,
            msg.externalId,
            { kind: "chat" },
            false,
          );
        }
      }
    }
  } else {
    rememberInboundIntent(runner, msg.externalId, { kind: "chat" }, false);
  }

  if (replay) return acknowledgeSkipped(msg.adapterStatePatch);

  const inboundPatchWithIntents = {
    ...msg.adapterStatePatch,
    inbound_intents: serializeInboundIntents(runner.inboundIntents),
  };

  const attachmentUploadIds: string[] = [];
  let text = msg.text;
  if (hasAttachments && ctx.teamHub.uploadAttachment) {
    let hadRetryableUploadFailure = false;
    const limit = Math.min(msg.attachments!.length, MAX_INBOUND_ATTACHMENTS);
    for (let index = 0; index < limit; index += 1) {
      const attachment = msg.attachments![index]!;
      const upload = await ctx.teamHub.uploadAttachment(runner.bindingId, {
        idempotencyKey: channelIdempotencyKey(
          `${runner.adapter.provider}-att`,
          `${msg.externalId}:${String(index)}`,
        ),
        filename: attachment.filename,
        ...(attachment.mediaType ? { mediaType: attachment.mediaType } : {}),
        bytes: attachment.bytes,
      });
      if (upload.ok) {
        attachmentUploadIds.push(upload.value);
        if (attachment.transcribe && ctx.teamHub.transcribeAttachment) {
          ctx.setTypingBestEffort(true);
          const words = await ctx.teamHub.transcribeAttachment(
            runner.bindingId,
            upload.value,
          );
          if (words.ok) {
            text = [text, words.value].filter((part) => part.trim()).join("\n");
          } else {
            ctx.logger.log("warn", "channels.inbound_transcription_failed", {
              binding_id: runner.bindingId,
              external_id: msg.externalId,
              status: words.status,
            });
          }
        }
      } else if (upload.retryable) {
        hadRetryableUploadFailure = true;
      } else {
        ctx.logger.log("warn", "channels.inbound_attachment_rejected", {
          binding_id: runner.bindingId,
          external_id: msg.externalId,
          filename: attachment.filename,
          status: upload.status,
        });
      }
    }
    if (hadRetryableUploadFailure) {
      await ctx.teamHub
        .reportStatus(runner.bindingId, {
          adapter_state_patch: {
            inbound_intents: serializeInboundIntents(runner.inboundIntents),
          },
        })
        .catch(() => false);
      // Retry the whole message rather than dropping attachments on transient 5xx.
      throw new Error("Failed to upload inbound channel attachments");
    }
    if (!trimmedText && attachmentUploadIds.length === 0) {
      // TeamHub refused every attachment for good. Move past the message.
      return acknowledgeSkipped(msg.adapterStatePatch);
    }
  }
  if (!trimmedText && attachmentUploadIds.length === 0) return false;

  let contextMessageIds = msg.contextMessageIds
    ? [...msg.contextMessageIds]
    : undefined;
  if (
    (!contextMessageIds || contextMessageIds.length === 0) &&
    msg.quotedText?.trim() &&
    ctx.teamHub.listRecentMessages
  ) {
    const recent = await ctx.teamHub.listRecentMessages(runner.bindingId, 50);
    if (recent && recent.length > 0) {
      const matched = matchQuotedRoomMessage(recent, msg.quotedText);
      if (matched) contextMessageIds = [matched];
    }
  }

  const ingest = await ctx.teamHub.ingestInbound(runner.bindingId, {
    external_id: msg.externalId,
    sender_external_id: msg.senderExternalId,
    ...(text ? { text } : {}),
    ...(attachmentUploadIds.length > 0
      ? { attachment_upload_ids: attachmentUploadIds }
      : {}),
    ...(contextMessageIds && contextMessageIds.length > 0
      ? { context_message_ids: contextMessageIds }
      : {}),
    ...(inboundPatchWithIntents
      ? { adapter_state_patch: inboundPatchWithIntents }
      : {}),
  });
  if (!ingest.ok) {
    if (ingest.retryable) {
      await ctx.teamHub
        .reportStatus(runner.bindingId, {
          adapter_state_patch: {
            inbound_intents: serializeInboundIntents(runner.inboundIntents),
          },
        })
        .catch(() => false);
      // Throw on transient failures so the adapter does not advance its cursor.
      throw new Error(
        `TeamHub inbound ingest failed (HTTP ${String(ingest.status)})`,
      );
    }
    // Permanent 4xx rejections (e.g. >50k-rune text or mismatched sender)
    // are logged and skipped so one bad message never poison-pills the cursor.
    ctx.logger.log("warn", "channels.inbound_rejected", {
      binding_id: runner.bindingId,
      external_id: msg.externalId,
      status: ingest.status,
    });
    return (
      ([400, 413, 422].includes(ingest.status) ||
        ingest.idempotencyConflict === true) &&
      acknowledgeSkipped(msg.adapterStatePatch)
    );
  }
  const response = ingest.value;
  if (!runner.ownerExternalId && msg.senderExternalId.trim()) {
    runner.ownerExternalId = msg.senderExternalId.trim();
  }
  if (response.room_id) {
    if (runner.roomId && runner.roomId !== response.room_id) {
      ctx.resetRunnerForRoomSwitch(response.room_id);
      void ctx.drainOutbound();
    } else {
      runner.roomId = response.room_id;
    }
  }
  if (response.message_id && runner.adapter.recordInboundMessageId) {
    const patch = runner.adapter.recordInboundMessageId(
      msg.externalId,
      response.message_id,
    );
    if (patch) {
      await ctx.teamHub.reportStatus(runner.bindingId, {
        adapter_state_patch: patch,
      });
    }
  }
  if (response.kind === "no_another_me") {
    return ctx.teamHub.reportStatus(runner.bindingId, {
      runtime_error_code: "NO_ANOTHER_ME",
      ...(msg.adapterStatePatch
        ? { adapter_state_patch: msg.adapterStatePatch }
        : {}),
    });
  }
  ctx.setTypingBestEffort(true);
  return true;
}
