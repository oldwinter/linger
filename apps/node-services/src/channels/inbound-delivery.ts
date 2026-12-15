import {
  advancePendingCard,
  channelIdempotencyKey,
  matchQuotedRoomMessage,
} from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import type { InboundChannelMessage } from "./adapter.js";
import type { OutboundRunnerState } from "./outbound-delivery.js";
import {
  matchesPendingCardTarget,
  serializeInboundIntents,
  type BoundInboundIntent,
  type ExpectedPendingCardTarget,
} from "./pending-card-codec.js";
import type {
  PendingCardReplyResult,
  QuestionWalRecoveryResult,
} from "./pending-card-reply.js";
import { parseApprovalReactionEmoji } from "./reaction-approval-lingerx.js";
import {
  hasRecoverableSentQuestionWal,
  hasUncommittedQuestionDelivery,
  isPendingCardSuperseded,
} from "./supervisor-room-state.js";
import type { ChannelsTeamHubClient } from "./teamhub-client.js";

const MAX_INBOUND_ATTACHMENTS = 5;
export const MAX_INBOUND_INTENTS = 100;

export interface InboundDeliveryRunner extends OutboundRunnerState {
  readonly controller: AbortController;
  readonly handledCardExternalIds: Set<string>;
  readonly inboundIntents: Map<string, BoundInboundIntent>;
  readonly persistedInboundIntentIds: Set<string>;
  ownerExternalId?: string | undefined;
  initialOutboundSynced: boolean;
}

export interface InboundDeliveryContext {
  readonly teamHub: ChannelsTeamHubClient;
  readonly logger: JsonLogger;
  readonly drainOutbound: () => Promise<void>;
  readonly resetRunnerForRoomSwitch: (newRoomId: string) => void;
  readonly rememberHandledCard: (externalId: string) => void;
  readonly sendNotice: (text: string) => Promise<void>;
  readonly setTypingBestEffort: (active: boolean) => void;
  readonly tryHandleEmojiReaction?: (
    msg: InboundChannelMessage,
    trimmedText: string,
  ) => Promise<{
    readonly handled: boolean;
    readonly patchPersisted: boolean;
    readonly stopProcessing: boolean;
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
  if (runner.handledCardExternalIds.has(msg.externalId)) {
    return false;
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

  // Fork-only lightweight 👍 / 👎 approval hook for plain-text channels
  // without native reaction events (zero edits to upstream provider code).
  if (
    trimmedText &&
    !hasAttachments &&
    !hasQuote &&
    !msg.hasMedia &&
    runner.pendingCard?.kind === "approval" &&
    ctx.tryHandleEmojiReaction &&
    parseApprovalReactionEmoji(trimmedText, { allowShortcodes: false }) !==
      undefined
  ) {
    const reactionResult = await ctx.tryHandleEmojiReaction(msg, trimmedText);
    if (reactionResult.handled) return reactionResult.patchPersisted;
    if (reactionResult.stopProcessing) return false;
  }

  // Bind each inbound externalId on first evaluation to either its exact
  // target decision card (decisionId, version, cardKind, stepIndex) or
  // normal chat intent so timed-out replays can never mis-approve a newer
  // permission card that arrived while the old update was pending retry.
  const existingIntent = runner.inboundIntents.get(msg.externalId);
  if (existingIntent) {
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
      if (cardResult.handled) return cardResult.patchPersisted;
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
    // Telegram message dates only have 1-second resolution; reject plain-text
    // decision replies whose second is earlier than OR equal to the card's
    // prompted second because they cannot be proven strictly newer.
    const predatesOrSameSecondAsCard =
      activeCard.promptedAtMs !== undefined &&
      msg.providerTimestampMs !== undefined &&
      Math.floor(msg.providerTimestampMs / 1000) <=
        Math.floor(activeCard.promptedAtMs / 1000);
    if (predatesOrSameSecondAsCard) {
      ctx.logger.log("warn", "channels.inbound_predates_active_card", {
        binding_id: runner.bindingId,
        external_id: msg.externalId,
        active_decision_id: activeCard.decisionId,
        provider_timestamp_ms: msg.providerTimestampMs,
        prompted_at_ms: activeCard.promptedAtMs,
      });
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
        if (cardResult.handled) return cardResult.patchPersisted;
        rememberInboundIntent(runner, msg.externalId, { kind: "chat" }, false);
      } else {
        rememberInboundIntent(runner, msg.externalId, { kind: "chat" }, false);
      }
    }
  } else {
    rememberInboundIntent(runner, msg.externalId, { kind: "chat" }, false);
  }

  const inboundPatchWithIntents = {
    ...msg.adapterStatePatch,
    inbound_intents: serializeInboundIntents(runner.inboundIntents),
  };

  const attachmentUploadIds: string[] = [];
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
      return false;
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
    ...(msg.text ? { text: msg.text } : {}),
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
    return false;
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
