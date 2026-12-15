import {
  channelChunks,
  channelText,
  formatPendingCard,
  formatUnsupportedCardNotice,
  isCardPlaceholderMessage,
  type DecisionCardLike,
  type PendingCardState,
} from "@linger/service-kit/channel-bridge";

import {
  extractHtmlPageAttachments,
  type HtmlPageAttachment,
} from "./html-page-attachment.js";
import {
  deliverCardChanged,
  deliverDocument,
  isAbortedSendOutcome,
  isPermanentSendRejection,
  isRunnerActive,
  isSamePendingCardStep,
  reconcileConcurrentPendingCardChange,
  recordRunnerSendFailureRateLimitState,
  reportSendFailure,
  resolveAtomicCardWrite,
  resolveConditionalRateLimitClearFields,
  sameRoomCasFields,
  sendCardWithRetry,
  sendMediaWithRetry,
  sendTextWithRetry,
  shouldPauseOnSendFailure,
  stripActiveCardRef,
  type OutboundDeliveryContext,
  type OutboundEventProgress,
  type OutboundRunnerState,
  type OutboundSendAuth,
  type OutboundSendFailure,
} from "./outbound-delivery-helpers.js";
import {
  attachPendingCardOriginMeta,
  hasAdvancedQuestionDeliveryForCard,
  isPendingCardAlreadyAdvanced,
  isQuestionDeliveryProtectedForEvent,
  isSamePendingCardTransition,
  type PendingCardTransition,
} from "./pending-card-codec.js";
import {
  attachPendingApprovalReactionMeta,
  extractPendingApprovalReactionMeta,
} from "./reaction-approval-lingerx.js";
import {
  isPendingCardNewerThanEventSeq,
  shouldClearSupersededPendingCardAtWatermark,
} from "./supervisor-room-state.js";
import type { InternalIMChannelOutboundEvent } from "./teamhub-client.js";

export {
  applyCommittedRoomTransition,
  cardRefMatchesPendingCard,
  extractActiveCardRef,
  isAbortedSendOutcome,
  isPermanentSendRejection,
  parseOutboundEventProgress,
  sameRoomCasFields,
  sendCardWithRetry,
  sendTextWithRetry,
  verifyRunnerAuthorized,
  type OutboundDeliveryContext,
  type OutboundEventProgress,
  type OutboundRunnerState,
  type OutboundSendAuth,
} from "./outbound-delivery-helpers.js";

/**
 * Projects and delivers a single outbound Channel Room event with at-most-once
 * watermark semantics and CAS pending-card tracking.
 */
export async function deliverChannelEvent(
  runner: OutboundRunnerState,
  event: InternalIMChannelOutboundEvent,
  ctx: OutboundDeliveryContext,
  eventRoomId: string = runner.roomId ?? "",
): Promise<boolean> {
  if (!isRunnerActive(runner, eventRoomId)) return false;
  if (event.room_seq <= runner.outboundSeq) return true;

  if (event.event_type === "card_changed") {
    return deliverCardChanged(
      runner,
      event,
      ctx,
      eventRoomId,
      shouldClearSupersededPendingCardAtWatermark(
        runner,
        eventRoomId,
        event.room_seq,
        false,
      ),
    );
  }

  const roomCas = () => sameRoomCasFields(runner, eventRoomId);

  const isAnotherMe =
    event.author_actor_id === runner.anotherMeActorId &&
    event.message_kind === "conversation";
  if (!isAnotherMe) {
    const clearTransition = Boolean(
      runner.pendingCardTransition &&
      runner.pendingCardTransition.roomId === eventRoomId &&
      runner.pendingCardTransition.roomSeq <= event.room_seq,
    );
    const superseded = shouldClearSupersededPendingCardAtWatermark(
      runner,
      eventRoomId,
      event.room_seq,
      clearTransition,
    );
    const clearStalePreTransitionCard = superseded.clearCard;
    const clearStaleQuestionDelivery = superseded.clearQuestionDelivery;
    const clearStaleProgress = superseded.clearOutboundProgress;
    const patch: Record<string, unknown> = {
      ...(clearTransition ? { pending_card_transition: null } : {}),
      ...(clearStalePreTransitionCard ? { active_card_ref: null } : {}),
      ...(clearStaleQuestionDelivery
        ? { pending_question_delivery: null }
        : {}),
      ...(clearStaleProgress ? { outbound_progress: null } : {}),
    };
    const ok = await ctx.teamHub.reportStatus(runner.bindingId, {
      ...roomCas(),
      outbound_room_seq: event.room_seq,
      ...(clearStalePreTransitionCard ? { clear_pending_card: true } : {}),
      ...(Object.keys(patch).length > 0 ? { adapter_state_patch: patch } : {}),
    });
    if (!ok || runner.roomId !== eventRoomId) return false;
    runner.outboundSeq = event.room_seq;
    if (clearTransition) {
      runner.pendingCardTransition = undefined;
    }
    if (clearStaleProgress) {
      runner.outboundProgress = undefined;
      runner.armedCardProgressKey = undefined;
    }
    if (clearStaleQuestionDelivery) {
      runner.pendingQuestionDelivery = undefined;
    }
    if (clearStalePreTransitionCard) {
      runner.pendingCard = undefined;
      runner.adapter.syncPendingCard?.(undefined);
    }
    return true;
  }

  const caps = runner.adapter.capabilities;
  const chunks: string[] = [];
  let htmlAttachments: readonly HtmlPageAttachment[] = [];
  let nextPendingCard: PendingCardState | undefined;
  let interactiveCardPrompt: string | undefined;
  const card = event.card as DecisionCardLike | undefined;

  if (
    event.raw_message?.trim() &&
    !(card && isCardPlaceholderMessage(event.raw_message, card))
  ) {
    let outboundText = event.raw_message;
    if (runner.adapter.sendMedia) {
      const extracted = extractHtmlPageAttachments(event.raw_message);
      if (extracted.extracted) {
        outboundText = extracted.text;
        htmlAttachments = extracted.attachments;
      }
    }
    if (outboundText.trim()) {
      chunks.push(
        ...(runner.adapter.splitText
          ? runner.adapter.splitText(outboundText)
          : runner.adapter.formatText
            ? channelChunks(
                runner.adapter.formatText(outboundText),
                caps.maxTextChars,
              )
            : channelText(outboundText, caps.maxTextChars)),
      );
    }
  }

  let firstCardChunkIndex = chunks.length;
  if (card) {
    const formatted = formatPendingCard(card, runner.humanActorId);
    if (formatted) {
      const basePending = event.message_id
        ? { ...formatted.state, messageId: event.message_id }
        : formatted.state;
      nextPendingCard = attachPendingCardOriginMeta(
        attachPendingApprovalReactionMeta(
          basePending,
          extractPendingApprovalReactionMeta(event.card),
        ),
        {
          ...(eventRoomId ? { roomId: eventRoomId } : {}),
          roomSeq: event.room_seq,
        },
      );
      firstCardChunkIndex = chunks.length;
      if (runner.adapter.sendCard) {
        const cardChunks = runner.adapter.splitPlainText
          ? runner.adapter.splitPlainText(formatted.text)
          : runner.adapter.splitText
            ? runner.adapter.splitText(formatted.text)
            : channelText(formatted.text, caps.maxTextChars);
        if (cardChunks.length > 1) {
          chunks.push(...cardChunks.slice(0, -1));
          interactiveCardPrompt = cardChunks[cardChunks.length - 1];
        } else {
          interactiveCardPrompt = cardChunks[0] ?? formatted.text;
        }
      } else {
        chunks.push(...channelText(formatted.text, caps.maxTextChars));
      }
    } else {
      const notice = formatUnsupportedCardNotice(card, undefined);
      if (notice) {
        chunks.push(...channelText(notice, caps.maxTextChars));
      }
    }
  }

  const documents = event.documents ?? [];
  const hasTrailingMedia = documents.length > 0 || htmlAttachments.length > 0;
  if (
    chunks.length === 0 &&
    !interactiveCardPrompt &&
    !hasTrailingMedia &&
    event.has_html_fragment
  ) {
    chunks.push("Interactive content is available in Linger.");
  }

  if (chunks.length === 0 && !interactiveCardPrompt && !hasTrailingMedia) {
    const clearTransition = Boolean(
      runner.pendingCardTransition &&
      runner.pendingCardTransition.roomId === eventRoomId &&
      runner.pendingCardTransition.roomSeq <= event.room_seq,
    );
    const superseded = shouldClearSupersededPendingCardAtWatermark(
      runner,
      eventRoomId,
      event.room_seq,
      clearTransition,
    );
    const clearCard = superseded.clearCard;
    const clearStaleQuestionDelivery = superseded.clearQuestionDelivery;
    const clearStaleProgress = superseded.clearOutboundProgress;
    const emptyPatch: Record<string, unknown> = {
      ...(clearCard ? { active_card_ref: null } : {}),
      ...(clearStaleQuestionDelivery
        ? { pending_question_delivery: null }
        : {}),
      ...(clearStaleProgress ? { outbound_progress: null } : {}),
      ...(clearTransition ? { pending_card_transition: null } : {}),
    };
    const ok = await ctx.teamHub.reportStatus(runner.bindingId, {
      ...roomCas(),
      outbound_room_seq: event.room_seq,
      ...(clearCard ? { clear_pending_card: true } : {}),
      ...(Object.keys(emptyPatch).length > 0
        ? { adapter_state_patch: emptyPatch }
        : {}),
    });
    if (!ok || runner.roomId !== eventRoomId) return false;
    runner.outboundSeq = event.room_seq;
    if (clearTransition) {
      runner.pendingCardTransition = undefined;
    }
    if (clearStaleProgress) {
      runner.outboundProgress = undefined;
      runner.armedCardProgressKey = undefined;
    }
    if (clearStaleQuestionDelivery) {
      runner.pendingQuestionDelivery = undefined;
    }
    if (clearCard) {
      runner.pendingCard = undefined;
      runner.adapter.syncPendingCard?.(undefined);
    }
    return true;
  }

  const deferredWatermark = Boolean(caps.commitWatermarkAfterDelivery);
  let progress: OutboundEventProgress | undefined;
  if (deferredWatermark) {
    progress =
      runner.outboundProgress &&
      runner.outboundProgress.roomId === eventRoomId &&
      runner.outboundProgress.roomSeq === event.room_seq
        ? runner.outboundProgress
        : {
            roomId: eventRoomId,
            roomSeq: event.room_seq,
            sentChunks: 0,
            cardSent: false,
            cardPersisted: false,
            sentHtmlAttachments: 0,
            sentDocuments: 0,
          };
    runner.outboundProgress = progress;
  }

  // Before sending or replaying a decision card (even if outbound_progress has
  // cardSent=false after a crash/restart), inspect persisted/in-memory advanced
  // steps and TeamHub decision status so we NEVER resend Q1 or overwrite Q2+.
  let cardAlreadyAdvanced = Boolean(
    nextPendingCard &&
    isPendingCardAlreadyAdvanced(runner.pendingCard, nextPendingCard),
  );
  const hasAdvancedQuestionWal = Boolean(
    nextPendingCard &&
    hasAdvancedQuestionDeliveryForCard(
      runner.pendingQuestionDelivery,
      nextPendingCard,
    ),
  );
  let cardDecisionClosed = false;
  if (
    nextPendingCard &&
    !cardAlreadyAdvanced &&
    deferredWatermark &&
    (runner.initialOutboundSynced === false ||
      Boolean(runner.pendingCardTransition) ||
      Boolean(progress && (progress.cardSent || progress.sentChunks > 0))) &&
    ctx.teamHub.checkDecisionOpen
  ) {
    const openState = await ctx.teamHub.checkDecisionOpen(
      runner.bindingId,
      nextPendingCard.decisionId,
    );
    if (!isRunnerActive(runner, eventRoomId) || openState === "error") {
      return false;
    }
    cardAlreadyAdvanced = isPendingCardAlreadyAdvanced(
      runner.pendingCard,
      nextPendingCard,
    );
    if (openState === "closed") {
      cardDecisionClosed = true;
    }
  }

  if (cardDecisionClosed && nextPendingCard) {
    // When a superseding decision card B already entered pending_card_transition
    // (or had outbound dispatch progress) and is now closed on TeamHub, we MUST
    // unconditionally clear any pre-transition active card A, active_card_ref,
    // pending_question_delivery, and in-memory adapter cache atomically BEFORE
    // clearing pending_card_transition or advancing the watermark so queued
    // plain-text replies (e.g. "1") can never mis-approve old card A.
    const matchesPendingTransition = Boolean(
      runner.pendingCardTransition &&
      runner.pendingCardTransition.roomId === eventRoomId &&
      (runner.pendingCardTransition.decisionId === nextPendingCard.decisionId ||
        runner.pendingCardTransition.roomSeq <= event.room_seq),
    );
    const hadDispatchProgress = Boolean(
      progress && (progress.cardSent || progress.sentChunks > 0),
    );
    const hasOlderSupersededCard = Boolean(
      runner.pendingCard &&
      runner.pendingCard.decisionId !== nextPendingCard.decisionId &&
      !isPendingCardNewerThanEventSeq(runner, eventRoomId, event.room_seq),
    );
    const clearUnconditionally =
      matchesPendingTransition ||
      hadDispatchProgress ||
      hasAdvancedQuestionWal ||
      hasOlderSupersededCard;
    const clearActiveCard =
      clearUnconditionally ||
      runner.pendingCard?.decisionId === nextPendingCard.decisionId;
    const clearMatchingQuestionDelivery =
      (clearUnconditionally ||
        runner.pendingQuestionDelivery?.decisionId ===
          nextPendingCard.decisionId) &&
      !isQuestionDeliveryProtectedForEvent(
        runner.pendingQuestionDelivery,
        eventRoomId,
        event.room_seq,
        {
          currentDecisionId: nextPendingCard.decisionId,
          allowSelf: true,
          initialOutboundSynced: runner.initialOutboundSynced,
        },
      );
    const hasNewerTransition = Boolean(
      runner.pendingCardTransition &&
      runner.pendingCardTransition.roomId === eventRoomId &&
      runner.pendingCardTransition.roomSeq > event.room_seq &&
      runner.pendingCardTransition.decisionId !== nextPendingCard.decisionId,
    );
    const closedPatch: Record<string, unknown> = {
      ...(deferredWatermark
        ? {
            outbound_progress: null,
            ...(!hasNewerTransition ? { pending_card_transition: null } : {}),
          }
        : {}),
      ...(clearMatchingQuestionDelivery
        ? { pending_question_delivery: null }
        : {}),
      ...(clearActiveCard ? { active_card_ref: null } : {}),
    };
    const ok = await ctx.teamHub.reportStatus(runner.bindingId, {
      ...roomCas(),
      outbound_room_seq: event.room_seq,
      clear_pending_card: true,
      ...(clearUnconditionally
        ? {}
        : { clear_pending_card_decision_id: nextPendingCard.decisionId }),
      ...(Object.keys(closedPatch).length > 0
        ? { adapter_state_patch: closedPatch }
        : {}),
    });
    if (!ok || !isRunnerActive(runner, eventRoomId)) return false;
    runner.outboundSeq = event.room_seq;
    if (deferredWatermark) {
      runner.outboundProgress = undefined;
      runner.armedCardProgressKey = undefined;
      if (
        runner.pendingCardTransition &&
        runner.pendingCardTransition.roomId === eventRoomId &&
        (runner.pendingCardTransition.decisionId ===
          nextPendingCard.decisionId ||
          runner.pendingCardTransition.roomSeq <= event.room_seq)
      ) {
        runner.pendingCardTransition = undefined;
      }
    }
    if (clearMatchingQuestionDelivery) {
      runner.pendingQuestionDelivery = undefined;
    }
    if (clearActiveCard) {
      runner.pendingCard = undefined;
      runner.adapter.syncPendingCard?.(undefined);
    }
    return true;
  }

  // If cold-start recovery hydrated an uncertain `dispatching_question` WAL for
  // a higher step of this card even though Q1 was missing from pending_card,
  // suspend safely without resending Q1 or Q2 and clear any pre-transition card.
  if (
    hasAdvancedQuestionWal &&
    nextPendingCard &&
    runner.pendingQuestionDelivery?.phase === "dispatching_question" &&
    runner.pendingQuestionDelivery.uncertainRestart &&
    !isSamePendingCardStep(runner.pendingCard, nextPendingCard)
  ) {
    ctx.logger.log(
      "warn",
      "channels.outbound_question_wal_uncertain_suspended",
      {
        binding_id: runner.bindingId,
        room_seq: event.room_seq,
        decision_id: nextPendingCard.decisionId,
        step_index: runner.pendingQuestionDelivery.stepIndex,
      },
    );
    const ok = await ctx.teamHub.reportStatus(runner.bindingId, {
      ...roomCas(),
      outbound_room_seq: event.room_seq,
      clear_pending_card: true,
      adapter_state_patch: {
        active_card_ref: null,
        pending_question_delivery: null,
        ...(deferredWatermark
          ? {
              outbound_progress: null,
              pending_card_transition: null,
            }
          : {}),
      },
    });
    if (!ok || !isRunnerActive(runner, eventRoomId)) return false;
    runner.outboundSeq = event.room_seq;
    runner.outboundProgress = undefined;
    runner.armedCardProgressKey = undefined;
    if (
      runner.pendingCardTransition &&
      runner.pendingCardTransition.roomId === eventRoomId &&
      runner.pendingCardTransition.roomSeq <= event.room_seq
    ) {
      runner.pendingCardTransition = undefined;
    }
    runner.pendingQuestionDelivery = undefined;
    runner.pendingCard = undefined;
    runner.adapter.syncPendingCard?.(undefined);
    await sendTextWithRetry(
      runner,
      "Please open Linger to complete this prompt.",
      event.room_seq,
      undefined,
      { ctx, eventRoomId },
    );
    return true;
  }

  const skipCardSend = cardAlreadyAdvanced || hasAdvancedQuestionWal;

  // Check adapter pre-flight readiness BEFORE advancing outbound_room_seq so
  // local cooldowns or an unknown recipient never permanently burn messages.
  if (!skipCardSend && runner.adapter.canSend) {
    const preflight = runner.adapter.canSend();
    if (!preflight.ok) {
      if (!isRunnerActive(runner, eventRoomId)) return false;
      recordRunnerSendFailureRateLimitState(runner, preflight);
      await reportSendFailure(
        ctx,
        runner.bindingId,
        preflight,
        undefined,
        roomCas(),
      );
      if (preflight.cooldownSec && preflight.cooldownSec > 0) {
        ctx.scheduleRetry?.(runner, preflight.cooldownSec * 1000);
      }
      return false;
    }
  }

  if (!deferredWatermark) {
    // Advance watermark at-most-once so restarts never replay sent messages.
    // Only clear an older pending card when a new card supersedes it (or when
    // a newer card's WAL/transition already superseded it at <= room_seq);
    // ordinary follow-up text leaves an unanswered pending card armed.
    const hasOlderSupersededCard = Boolean(
      nextPendingCard &&
      runner.pendingCard &&
      runner.pendingCard.decisionId !== nextPendingCard.decisionId &&
      !isPendingCardNewerThanEventSeq(runner, eventRoomId, event.room_seq),
    );
    const nonCardSuperseded = !nextPendingCard
      ? shouldClearSupersededPendingCardAtWatermark(
          runner,
          eventRoomId,
          event.room_seq,
          false,
        )
      : undefined;
    const clearSuperseded = Boolean(
      (nextPendingCard && (!skipCardSend || hasOlderSupersededCard)) ||
      nonCardSuperseded?.clearCard,
    );
    const clearSupersededQuestionDelivery = nextPendingCard
      ? clearSuperseded &&
        !isQuestionDeliveryProtectedForEvent(
          runner.pendingQuestionDelivery,
          eventRoomId,
          event.room_seq,
          {
            currentDecisionId: nextPendingCard.decisionId,
            allowSelf: false,
            initialOutboundSynced: runner.initialOutboundSynced,
          },
        )
      : Boolean(nonCardSuperseded?.clearQuestionDelivery);
    const committed = await ctx.teamHub.reportStatus(runner.bindingId, {
      ...roomCas(),
      outbound_room_seq: event.room_seq,
      ...(clearSuperseded
        ? {
            clear_pending_card: true,
            adapter_state_patch: {
              active_card_ref: null,
              ...(clearSupersededQuestionDelivery
                ? { pending_question_delivery: null }
                : {}),
              ...(nonCardSuperseded?.clearOutboundProgress
                ? { outbound_progress: null }
                : {}),
            },
          }
        : {}),
    });
    if (!committed) {
      ctx.logger.log("warn", "channels.outbound_watermark_commit_failed", {
        binding_id: runner.bindingId,
        room_seq: event.room_seq,
      });
      return false;
    }
    if (!isRunnerActive(runner, eventRoomId)) return false;
    runner.outboundSeq = event.room_seq;
    if (clearSuperseded) {
      runner.pendingCard = undefined;
      if (clearSupersededQuestionDelivery) {
        runner.pendingQuestionDelivery = undefined;
      }
      if (nonCardSuperseded?.clearOutboundProgress) {
        runner.outboundProgress = undefined;
        runner.armedCardProgressKey = undefined;
      }
      runner.adapter.syncPendingCard?.(undefined);
    }
  }

  ctx.setTypingBestEffort(runner, false);

  let adapterStatePatch: Record<string, unknown> | undefined;
  const mergeAdapterStatePatch = (
    patch: Record<string, unknown> | undefined,
  ): void => {
    if (patch) adapterStatePatch = { ...adapterStatePatch, ...patch };
  };

  const reportFailureAndPause = async (
    failure: OutboundSendFailure,
  ): Promise<false> => {
    if (!isRunnerActive(runner, eventRoomId)) return false;
    const failurePatch =
      deferredWatermark && progress
        ? { ...adapterStatePatch, outbound_progress: progress }
        : adapterStatePatch;
    await reportSendFailure(
      ctx,
      runner.bindingId,
      failure,
      failurePatch,
      roomCas(),
    );
    recordRunnerSendFailureRateLimitState(runner, failure);
    if (failure.cooldownSec && failure.cooldownSec > 0) {
      ctx.scheduleRetry?.(runner, failure.cooldownSec * 1000);
    }
    return false;
  };

  const skipPermanentlyRejectedEvent = async (
    failure: OutboundSendFailure,
  ): Promise<boolean> => {
    if (!isRunnerActive(runner, eventRoomId)) return false;
    ctx.logger.log("warn", "channels.outbound_message_permanently_rejected", {
      binding_id: runner.bindingId,
      room_seq: event.room_seq,
      ...(event.message_id ? { message_id: event.message_id } : {}),
      error_code: failure.errorCode,
    });
    // When abandoning a new decision card B on permanent rejection (initial or
    // cold-start replay), atomically clear any prior pending card A, its
    // active_card_ref, and pending_question_delivery in the same DB update
    // BEFORE advancing the outbound watermark so queued replies never mis-approve A.
    const hasOlderSupersededCard = Boolean(
      nextPendingCard &&
      runner.pendingCard &&
      runner.pendingCard.decisionId !== nextPendingCard.decisionId &&
      !isPendingCardNewerThanEventSeq(runner, eventRoomId, event.room_seq),
    );
    const nonCardSuperseded = !nextPendingCard
      ? shouldClearSupersededPendingCardAtWatermark(
          runner,
          eventRoomId,
          event.room_seq,
          false,
        )
      : undefined;
    const clearSupersededCard = Boolean(
      (nextPendingCard && (!skipCardSend || hasOlderSupersededCard)) ||
      nonCardSuperseded?.clearCard,
    );
    const clearSupersededQuestionDelivery = nextPendingCard
      ? clearSupersededCard &&
        !isQuestionDeliveryProtectedForEvent(
          runner.pendingQuestionDelivery,
          eventRoomId,
          event.room_seq,
          {
            currentDecisionId: nextPendingCard.decisionId,
            allowSelf: true,
            initialOutboundSynced: runner.initialOutboundSynced,
          },
        )
      : Boolean(nonCardSuperseded?.clearQuestionDelivery);
    const hasNewerTransition = Boolean(
      runner.pendingCardTransition &&
      runner.pendingCardTransition.roomId === eventRoomId &&
      runner.pendingCardTransition.roomSeq > event.room_seq,
    );
    const basePatch = clearSupersededCard
      ? stripActiveCardRef(adapterStatePatch)
      : adapterStatePatch;
    const skipPatch: Record<string, unknown> = {
      ...basePatch,
      ...(clearSupersededCard
        ? {
            active_card_ref: null,
            ...(clearSupersededQuestionDelivery
              ? { pending_question_delivery: null }
              : {}),
          }
        : {}),
      ...(deferredWatermark
        ? {
            outbound_progress: null,
            ...(!hasNewerTransition ? { pending_card_transition: null } : {}),
          }
        : {}),
    };
    const committed = await ctx.teamHub.reportStatus(runner.bindingId, {
      ...roomCas(),
      ...(clearSupersededCard ? { clear_pending_card: true } : {}),
      ...(deferredWatermark ? { outbound_room_seq: event.room_seq } : {}),
      ...(failure.runtimeStatus
        ? { runtime_status: failure.runtimeStatus }
        : {}),
      runtime_error_code: failure.errorCode,
      ...(Object.keys(skipPatch).length > 0
        ? { adapter_state_patch: skipPatch }
        : {}),
    });
    if (!committed || !isRunnerActive(runner, eventRoomId)) return false;
    recordRunnerSendFailureRateLimitState(runner, failure);
    if (clearSupersededCard) {
      runner.pendingCard = undefined;
      if (clearSupersededQuestionDelivery) {
        runner.pendingQuestionDelivery = undefined;
      }
      runner.adapter.syncPendingCard?.(undefined);
    }
    if (deferredWatermark) {
      runner.outboundSeq = event.room_seq;
      runner.outboundProgress = undefined;
      runner.armedCardProgressKey = undefined;
      if (
        runner.pendingCardTransition &&
        runner.pendingCardTransition.roomId === eventRoomId &&
        runner.pendingCardTransition.roomSeq <= event.room_seq
      ) {
        runner.pendingCardTransition = undefined;
      }
    }
    return true;
  };

  const cardPreviouslySent = Boolean(progress?.cardSent);
  const cardPreviouslyPersisted = Boolean(progress?.cardPersisted);
  const expectedTransition: PendingCardTransition | undefined =
    deferredWatermark && nextPendingCard
      ? {
          roomId: eventRoomId,
          roomSeq: event.room_seq,
          decisionId: nextPendingCard.decisionId,
          version: nextPendingCard.version,
          cardKind: nextPendingCard.kind,
          ...(nextPendingCard.kind === "question"
            ? { stepIndex: nextPendingCard.currentIndex }
            : {}),
          ...(event.message_id ? { messageId: event.message_id } : {}),
        }
      : undefined;
  let transitionPersisted =
    !expectedTransition ||
    cardPreviouslySent ||
    isSamePendingCardTransition(
      runner.pendingCardTransition,
      expectedTransition,
    );
  const ensurePendingCardTransitionPersisted = async (): Promise<boolean> => {
    if (transitionPersisted || !expectedTransition) return true;
    if (!isRunnerActive(runner, eventRoomId)) return false;
    if (
      runner.pendingCardTransition &&
      runner.pendingCardTransition.roomId === eventRoomId &&
      runner.pendingCardTransition.roomSeq > event.room_seq
    ) {
      // Never overwrite a newer card's pending_card_transition while replaying
      // an earlier event in the same room.
      transitionPersisted = true;
      return true;
    }
    // WAL pre-write: persist pending_card_transition BEFORE physically sending
    // any new decision card so a post-send write failure + cold restart never
    // allows plain-text replies to bind against a stale pre-transition card.
    const walPatch = progress
      ? {
          ...adapterStatePatch,
          outbound_progress: progress,
          pending_card_transition: expectedTransition,
        }
      : {
          ...adapterStatePatch,
          pending_card_transition: expectedTransition,
        };
    const walSaved = await ctx.teamHub.reportStatus(runner.bindingId, {
      ...roomCas(),
      adapter_state_patch: walPatch,
    });
    if (!walSaved || !isRunnerActive(runner, eventRoomId)) {
      ctx.logger.log("warn", "channels.pending_card_transition_wal_failed", {
        binding_id: runner.bindingId,
        room_seq: event.room_seq,
        decision_id: expectedTransition.decisionId,
      });
      return false;
    }
    runner.pendingCardTransition = expectedTransition;
    if (
      runner.pendingCard &&
      runner.pendingCard.decisionId !== expectedTransition.decisionId
    ) {
      runner.adapter.syncPendingCard?.(undefined);
    }
    transitionPersisted = true;
    return true;
  };

  const sendAuth: OutboundSendAuth = { ctx, eventRoomId };
  const startChunk = progress ? progress.sentChunks : 0;
  let sentAnyOutbound = false;
  let lastExternalMessageId: string | undefined;
  const outboundExternalMessageIds: string[] = [];
  const recordOutboundMessageId = (id: string | undefined): void => {
    const trimmed = id?.trim();
    if (!trimmed) return;
    lastExternalMessageId = trimmed;
    if (!outboundExternalMessageIds.includes(trimmed)) {
      outboundExternalMessageIds.push(trimmed);
    }
  };
  if (!skipCardSend) {
    for (let i = startChunk; i < chunks.length; i += 1) {
      if (nextPendingCard && (i >= firstCardChunkIndex || i === startChunk)) {
        if (!(await ensurePendingCardTransitionPersisted())) {
          return false;
        }
      }
      const outcome = await sendTextWithRetry(
        runner,
        chunks[i]!,
        event.room_seq,
        event.message_id,
        sendAuth,
      );
      if (!outcome.ok) {
        if (isAbortedSendOutcome(outcome)) return false;
        if (isPermanentSendRejection(outcome)) {
          return skipPermanentlyRejectedEvent(outcome);
        }
        return reportFailureAndPause(outcome);
      }
      sentAnyOutbound = true;
      if (outcome.externalMessageId) {
        recordOutboundMessageId(outcome.externalMessageId);
      }
      mergeAdapterStatePatch(stripActiveCardRef(outcome.adapterStatePatch));
      if (progress) {
        progress = { ...progress, sentChunks: i + 1 };
        runner.outboundProgress = progress;
      }
    }
  }

  let originalCardStatePatch: Record<string, unknown> | undefined;
  if (nextPendingCard && progress?.cardPromptedAtMs !== undefined) {
    nextPendingCard = {
      ...nextPendingCard,
      promptedAtMs: progress.cardPromptedAtMs,
    };
  }
  if (
    nextPendingCard &&
    !cardAlreadyAdvanced &&
    cardPreviouslySent &&
    !cardPreviouslyPersisted &&
    progress?.cardStatePatch
  ) {
    originalCardStatePatch = progress.cardStatePatch;
    // Never unconditionally merge a stale card snapshot's active_card_ref:
    // resolveAtomicCardWrite checks the live step (e.g. Q1 vs Q2) before writing.
    mergeAdapterStatePatch(stripActiveCardRef(progress.cardStatePatch));
  }

  if (
    !skipCardSend &&
    interactiveCardPrompt &&
    nextPendingCard &&
    !progress?.cardSent
  ) {
    if (!(await ensurePendingCardTransitionPersisted())) {
      return false;
    }
    const cardOutcome = await sendCardWithRetry(
      runner,
      {
        text: interactiveCardPrompt,
        state: nextPendingCard,
        roomSeq: event.room_seq,
        ...(event.message_id ? { teamHubMessageId: event.message_id } : {}),
      },
      sendAuth,
    );
    if (!cardOutcome.ok) {
      if (isAbortedSendOutcome(cardOutcome)) return false;
      if (isPermanentSendRejection(cardOutcome)) {
        return skipPermanentlyRejectedEvent(cardOutcome);
      }
      return reportFailureAndPause(cardOutcome);
    }
    sentAnyOutbound = true;
    if (cardOutcome.externalMessageId) {
      recordOutboundMessageId(cardOutcome.externalMessageId);
    }
    if (cardOutcome.sentAtMs !== undefined) {
      nextPendingCard = {
        ...nextPendingCard,
        promptedAtMs: cardOutcome.sentAtMs,
      };
    }
    originalCardStatePatch = cardOutcome.adapterStatePatch;
    mergeAdapterStatePatch(stripActiveCardRef(cardOutcome.adapterStatePatch));
    if (progress) {
      progress = {
        ...progress,
        cardSent: true,
        cardPersisted: false,
        ...(cardOutcome.sentAtMs !== undefined
          ? { cardPromptedAtMs: cardOutcome.sentAtMs }
          : {}),
        ...(cardOutcome.adapterStatePatch
          ? { cardStatePatch: cardOutcome.adapterStatePatch }
          : {}),
      };
      runner.outboundProgress = progress;
    }
  } else if (
    !skipCardSend &&
    nextPendingCard &&
    progress &&
    !progress.cardSent
  ) {
    // Text-only adapter with deferred watermark: card text was delivered in chunks above.
    progress = {
      ...progress,
      cardSent: true,
      cardPersisted: false,
    };
    runner.outboundProgress = progress;
  }

  if (
    nextPendingCard &&
    (lastExternalMessageId || outboundExternalMessageIds.length > 0)
  ) {
    nextPendingCard = attachPendingApprovalReactionMeta(nextPendingCard, {
      ...(lastExternalMessageId
        ? { outboundExternalMessageId: lastExternalMessageId }
        : {}),
      ...(outboundExternalMessageIds.length > 0
        ? { outboundExternalMessageIds }
        : {}),
    });
  }

  // Separate cardSent (avoid duplicate Telegram sends) from cardPersisted
  // (TeamHub confirmed durable pending_card + active_card_ref persistence).
  // Never overwrite an already-persisted/advanced card on trailing media retry
  // or cold-start replay, never leave a superseded earlier card (C1) armed
  // when replaying or advancing past a newer card (C2), and never advance the
  // watermark until settled.
  const cardArmedKey = nextPendingCard
    ? `${eventRoomId}:${String(event.room_seq)}:${nextPendingCard.decisionId}:${String(nextPendingCard.version)}`
    : undefined;
  const currentCardIsSupersededPreCard = Boolean(
    nextPendingCard &&
    runner.pendingCard &&
    runner.pendingCard.decisionId !== nextPendingCard.decisionId &&
    !isPendingCardNewerThanEventSeq(runner, eventRoomId, event.room_seq),
  );
  let cardPersisted =
    (cardPreviouslyPersisted && !currentCardIsSupersededPreCard) ||
    (cardAlreadyAdvanced && !cardPreviouslySent) ||
    (hasAdvancedQuestionWal &&
      !cardPreviouslySent &&
      runner.armedCardProgressKey !== cardArmedKey &&
      isSamePendingCardStep(runner.pendingCard, nextPendingCard));
  let cardSuperseded = cardAlreadyAdvanced;
  if (
    nextPendingCard &&
    !cardPersisted &&
    isRunnerActive(runner, eventRoomId)
  ) {
    if (cardAlreadyAdvanced) {
      cardSuperseded = true;
    } else if (!cardPreviouslySent) {
      runner.pendingCard = nextPendingCard;
      runner.adapter.syncPendingCard?.(nextPendingCard);
      runner.armedCardProgressKey = cardArmedKey;
    } else if (runner.armedCardProgressKey === cardArmedKey) {
      if (!isSamePendingCardStep(runner.pendingCard, nextPendingCard)) {
        cardSuperseded = true;
      }
    } else if (
      runner.pendingCard === undefined ||
      isSamePendingCardStep(runner.pendingCard, nextPendingCard) ||
      !isPendingCardNewerThanEventSeq(runner, eventRoomId, event.room_seq)
    ) {
      runner.pendingCard = nextPendingCard;
      runner.adapter.syncPendingCard?.(nextPendingCard);
      runner.armedCardProgressKey = cardArmedKey;
    } else {
      cardSuperseded = true;
    }

    if (hasTrailingMedia) {
      const persistedProgress: OutboundEventProgress | undefined = progress
        ? {
            roomId: progress.roomId,
            roomSeq: progress.roomSeq,
            sentChunks: progress.sentChunks,
            cardSent: true,
            cardPersisted: true,
            ...(progress.cardPromptedAtMs !== undefined
              ? { cardPromptedAtMs: progress.cardPromptedAtMs }
              : {}),
            sentHtmlAttachments: progress.sentHtmlAttachments,
            sentDocuments: progress.sentDocuments,
          }
        : undefined;
      const buildCardReport = () => {
        const atomic = resolveAtomicCardWrite(
          runner,
          nextPendingCard,
          originalCardStatePatch,
          false,
          cardSuperseded,
          true,
        );
        const hasNewerActiveCard = Boolean(
          runner.pendingCard &&
          runner.pendingCard.decisionId !== nextPendingCard.decisionId &&
          isPendingCardNewerThanEventSeq(runner, eventRoomId, event.room_seq),
        );
        const clearStalePreCard = Boolean(
          !atomic.pendingCard &&
          !hasNewerActiveCard &&
          runner.pendingCard !== undefined &&
          runner.pendingCard.decisionId !== nextPendingCard.decisionId,
        );
        const clearStaleQuestionDelivery =
          runner.pendingQuestionDelivery !== undefined &&
          !isQuestionDeliveryProtectedForEvent(
            runner.pendingQuestionDelivery,
            eventRoomId,
            event.room_seq,
            {
              currentDecisionId: nextPendingCard.decisionId,
              allowSelf: false,
              initialOutboundSynced: runner.initialOutboundSynced,
            },
          );
        const hasNewerTransition = Boolean(
          runner.pendingCardTransition &&
          runner.pendingCardTransition.roomId === eventRoomId &&
          runner.pendingCardTransition.roomSeq > event.room_seq,
        );
        const cardPatch: Record<string, unknown> = {
          ...adapterStatePatch,
          ...(atomic.cardRefPatch ?? {}),
          ...(clearStalePreCard ? { active_card_ref: null } : {}),
          ...(deferredWatermark && persistedProgress
            ? { outbound_progress: persistedProgress }
            : {}),
          ...(deferredWatermark && !hasNewerTransition
            ? { pending_card_transition: null }
            : {}),
          ...(clearStaleQuestionDelivery
            ? { pending_question_delivery: null }
            : {}),
        };
        const rateLimitClear = resolveConditionalRateLimitClearFields(
          runner,
          eventRoomId,
          sentAnyOutbound,
        );
        return {
          writtenCard: atomic.pendingCard,
          clearedStalePreCard: clearStalePreCard,
          clearedStaleQuestionDelivery: clearStaleQuestionDelivery,
          rateLimitClearCode: rateLimitClear.capturedCode,
          report: {
            ...roomCas(),
            ...rateLimitClear.fields,
            touch_outbound: true,
            ...(clearStalePreCard ? { clear_pending_card: true } : {}),
            ...(atomic.pendingCard
              ? {
                  pending_card: atomic.pendingCard as unknown as Record<
                    string,
                    unknown
                  >,
                }
              : {}),
            ...(Object.keys(cardPatch).length > 0
              ? { adapter_state_patch: cardPatch }
              : {}),
          },
        };
      };
      let cardAttempt = buildCardReport();
      if (
        cardAttempt.writtenCard ||
        cardAttempt.clearedStalePreCard ||
        deferredWatermark
      ) {
        cardPersisted = await ctx.teamHub.reportStatus(
          runner.bindingId,
          cardAttempt.report,
        );
        if (!cardPersisted && isRunnerActive(runner, eventRoomId)) {
          cardAttempt = buildCardReport();
          cardPersisted = await ctx.teamHub.reportStatus(
            runner.bindingId,
            cardAttempt.report,
          );
        }
        if (cardPersisted) {
          if (
            cardAttempt.rateLimitClearCode &&
            runner.activeOutboundRateLimitErrorCode ===
              cardAttempt.rateLimitClearCode
          ) {
            runner.activeOutboundRateLimitErrorCode = undefined;
          }
          if (persistedProgress) {
            progress = persistedProgress;
            runner.outboundProgress = persistedProgress;
          }
          runner.armedCardProgressKey = undefined;
          if (
            cardAttempt.clearedStalePreCard &&
            runner.pendingCard &&
            runner.pendingCard.decisionId !== nextPendingCard.decisionId &&
            !isPendingCardNewerThanEventSeq(runner, eventRoomId, event.room_seq)
          ) {
            runner.pendingCard = undefined;
            runner.adapter.syncPendingCard?.(undefined);
          }
          if (
            deferredWatermark &&
            runner.pendingCardTransition &&
            runner.pendingCardTransition.roomId === eventRoomId &&
            runner.pendingCardTransition.roomSeq <= event.room_seq
          ) {
            runner.pendingCardTransition = undefined;
          }
          if (
            cardAttempt.clearedStaleQuestionDelivery &&
            !isQuestionDeliveryProtectedForEvent(
              runner.pendingQuestionDelivery,
              eventRoomId,
              event.room_seq,
              {
                currentDecisionId: nextPendingCard.decisionId,
                allowSelf: false,
                initialOutboundSynced: runner.initialOutboundSynced,
              },
            )
          ) {
            runner.pendingQuestionDelivery = undefined;
          }
          adapterStatePatch = undefined;
          if (cardAttempt.writtenCard) {
            await reconcileConcurrentPendingCardChange(
              runner,
              ctx,
              eventRoomId,
              cardAttempt.writtenCard,
            );
          }
          ctx.onTipCardPersisted?.();
        } else if (deferredWatermark) {
          // Card was sent to Telegram, but TeamHub has not confirmed card state
          // persistence yet; pause without advancing watermark so the next drain
          // backfills the live card step + active_card_ref without resending.
          return false;
        }
      }
    }
  }

  const startHtml = progress ? progress.sentHtmlAttachments : 0;
  for (let i = startHtml; i < htmlAttachments.length; i += 1) {
    const attachment = htmlAttachments[i]!;
    const outcome = await sendMediaWithRetry(
      runner,
      {
        filename: attachment.filename,
        mediaType: attachment.mediaType,
        bytes: attachment.bytes,
        roomSeq: event.room_seq,
        ...(event.message_id ? { teamHubMessageId: event.message_id } : {}),
      },
      sendAuth,
    );
    if (outcome.ok) {
      sentAnyOutbound = true;
      mergeAdapterStatePatch(outcome.adapterStatePatch);
      if (progress) {
        progress = { ...progress, sentHtmlAttachments: i + 1 };
        runner.outboundProgress = progress;
      }
      continue;
    }
    if (!isRunnerActive(runner, eventRoomId) || isAbortedSendOutcome(outcome)) {
      return false;
    }
    ctx.logger.log("warn", "channels.outbound_html_attachment_send_failed", {
      binding_id: runner.bindingId,
      filename: attachment.filename,
      error_code: outcome.errorCode,
    });
    if (shouldPauseOnSendFailure(outcome)) {
      return reportFailureAndPause(outcome);
    }
    const fallback = await sendTextWithRetry(
      runner,
      `Open Linger to view HTML page: ${attachment.filename}`,
      event.room_seq,
      event.message_id,
      sendAuth,
    );
    if (fallback.ok) {
      sentAnyOutbound = true;
      mergeAdapterStatePatch(fallback.adapterStatePatch);
      if (progress) {
        progress = { ...progress, sentHtmlAttachments: i + 1 };
        runner.outboundProgress = progress;
      }
    } else if (isAbortedSendOutcome(fallback)) {
      return false;
    } else if (isPermanentSendRejection(fallback)) {
      ctx.logger.log("warn", "channels.outbound_html_fallback_rejected", {
        binding_id: runner.bindingId,
        room_seq: event.room_seq,
        filename: attachment.filename,
        error_code: fallback.errorCode,
      });
      if (progress) {
        progress = { ...progress, sentHtmlAttachments: i + 1 };
        runner.outboundProgress = progress;
      }
    } else {
      return reportFailureAndPause(fallback);
    }
  }

  const startDoc = progress ? progress.sentDocuments : 0;
  for (let i = startDoc; i < documents.length; i += 1) {
    const doc = documents[i]!;
    const delivery = await deliverDocument(
      runner,
      ctx,
      eventRoomId,
      doc.document_id,
      doc.filename,
      doc.media_type,
      event.room_seq,
      event.message_id,
    );
    mergeAdapterStatePatch(delivery.adapterStatePatch);
    if (delivery.aborted || !isRunnerActive(runner, eventRoomId)) {
      return false;
    }
    if (delivery.fatalFailure) {
      return reportFailureAndPause(delivery.fatalFailure);
    }
    if (delivery.delivered) {
      sentAnyOutbound = true;
    }
    if (!delivery.delivered) {
      const fallback = await sendTextWithRetry(
        runner,
        `Open Linger to view document: ${doc.filename}`,
        event.room_seq,
        event.message_id,
        sendAuth,
      );
      if (fallback.ok) {
        sentAnyOutbound = true;
        mergeAdapterStatePatch(fallback.adapterStatePatch);
      } else if (isAbortedSendOutcome(fallback)) {
        return false;
      } else if (isPermanentSendRejection(fallback)) {
        ctx.logger.log("warn", "channels.outbound_document_fallback_rejected", {
          binding_id: runner.bindingId,
          room_seq: event.room_seq,
          document_id: doc.document_id,
          filename: doc.filename,
          error_code: fallback.errorCode,
        });
      } else {
        return reportFailureAndPause(fallback);
      }
    }
    if (progress) {
      progress = { ...progress, sentDocuments: i + 1 };
      runner.outboundProgress = progress;
    }
  }

  if (!isRunnerActive(runner, eventRoomId)) return false;

  const buildPostReport = () => {
    const atomic = nextPendingCard
      ? resolveAtomicCardWrite(
          runner,
          nextPendingCard,
          originalCardStatePatch,
          cardPersisted,
          cardSuperseded,
          true,
        )
      : {};
    const hasNewerActiveCard = Boolean(
      nextPendingCard &&
      runner.pendingCard &&
      runner.pendingCard.decisionId !== nextPendingCard.decisionId &&
      isPendingCardNewerThanEventSeq(runner, eventRoomId, event.room_seq),
    );
    const clearSupersededPreCard = Boolean(
      nextPendingCard &&
      !atomic.pendingCard &&
      !hasNewerActiveCard &&
      ((runner.pendingCard !== undefined &&
        runner.pendingCard.decisionId !== nextPendingCard.decisionId) ||
        (runner.pendingCard === undefined && !cardPersisted)),
    );
    const hasNewerTransition = Boolean(
      runner.pendingCardTransition &&
      runner.pendingCardTransition.roomId === eventRoomId &&
      runner.pendingCardTransition.roomSeq > event.room_seq,
    );
    const hasDueSameRoomTransition = Boolean(
      runner.pendingCardTransition &&
      runner.pendingCardTransition.roomId === eventRoomId &&
      runner.pendingCardTransition.roomSeq <= event.room_seq,
    );
    const clearTransition = Boolean(
      !hasNewerTransition &&
      ((deferredWatermark && Boolean(nextPendingCard)) ||
        hasDueSameRoomTransition),
    );
    const nonCardSuperseded = !nextPendingCard
      ? shouldClearSupersededPendingCardAtWatermark(
          runner,
          eventRoomId,
          event.room_seq,
          hasDueSameRoomTransition,
        )
      : undefined;
    const clearSupersededCard =
      clearSupersededPreCard || Boolean(nonCardSuperseded?.clearCard);
    const clearStaleQuestionDelivery = nextPendingCard
      ? Boolean(
          runner.pendingQuestionDelivery &&
          !isQuestionDeliveryProtectedForEvent(
            runner.pendingQuestionDelivery,
            eventRoomId,
            event.room_seq,
            {
              currentDecisionId: nextPendingCard.decisionId,
              allowSelf: false,
              initialOutboundSynced: runner.initialOutboundSynced,
            },
          ),
        )
      : Boolean(nonCardSuperseded?.clearQuestionDelivery);
    const mergedFinalPatch: Record<string, unknown> = {
      ...adapterStatePatch,
      ...(atomic.cardRefPatch ?? {}),
      ...(clearSupersededCard ? { active_card_ref: null } : {}),
      ...(deferredWatermark || nonCardSuperseded?.clearOutboundProgress
        ? { outbound_progress: null }
        : {}),
      ...(clearTransition ? { pending_card_transition: null } : {}),
      ...(clearStaleQuestionDelivery
        ? { pending_question_delivery: null }
        : {}),
    };
    const hasFinalPatch = Object.keys(mergedFinalPatch).length > 0;
    const rateLimitClear = resolveConditionalRateLimitClearFields(
      runner,
      eventRoomId,
      sentAnyOutbound,
    );
    return {
      writtenCard: atomic.pendingCard,
      clearedSupersededCard: clearSupersededCard,
      clearedStaleQuestionDelivery: clearStaleQuestionDelivery,
      clearedTransition: clearTransition,
      rateLimitClearCode: rateLimitClear.capturedCode,
      report: {
        ...roomCas(),
        ...rateLimitClear.fields,
        ...(deferredWatermark ? { outbound_room_seq: event.room_seq } : {}),
        touch_outbound: true,
        ...(clearSupersededCard ? { clear_pending_card: true } : {}),
        ...(atomic.pendingCard
          ? {
              pending_card: atomic.pendingCard as unknown as Record<
                string,
                unknown
              >,
            }
          : {}),
        ...(hasFinalPatch ? { adapter_state_patch: mergedFinalPatch } : {}),
      },
    };
  };

  let postAttempt = buildPostReport();
  let saved = await ctx.teamHub.reportStatus(
    runner.bindingId,
    postAttempt.report,
  );
  if (
    !saved &&
    (Boolean(postAttempt.writtenCard) ||
      postAttempt.clearedSupersededCard ||
      deferredWatermark) &&
    isRunnerActive(runner, eventRoomId)
  ) {
    // Re-read current card step on retry so an in-flight Q1 -> Q2 advance is
    // never overwritten by a stale Q1 payload.
    postAttempt = buildPostReport();
    saved = await ctx.teamHub.reportStatus(
      runner.bindingId,
      postAttempt.report,
    );
  }
  if (deferredWatermark) {
    if (!saved || !isRunnerActive(runner, eventRoomId)) return false;
    runner.outboundSeq = event.room_seq;
    runner.outboundProgress = undefined;
    runner.armedCardProgressKey = undefined;
  }
  if (saved) {
    if (
      postAttempt.rateLimitClearCode &&
      runner.activeOutboundRateLimitErrorCode === postAttempt.rateLimitClearCode
    ) {
      runner.activeOutboundRateLimitErrorCode = undefined;
    }
    runner.armedCardProgressKey = undefined;
    if (
      postAttempt.clearedSupersededCard &&
      runner.pendingCard &&
      (!nextPendingCard ||
        runner.pendingCard.decisionId !== nextPendingCard.decisionId) &&
      !isPendingCardNewerThanEventSeq(runner, eventRoomId, event.room_seq)
    ) {
      runner.pendingCard = undefined;
      runner.adapter.syncPendingCard?.(undefined);
    }
    if (
      postAttempt.clearedTransition &&
      runner.pendingCardTransition &&
      runner.pendingCardTransition.roomId === eventRoomId &&
      runner.pendingCardTransition.roomSeq <= event.room_seq
    ) {
      runner.pendingCardTransition = undefined;
    }
    if (
      postAttempt.clearedStaleQuestionDelivery &&
      !isQuestionDeliveryProtectedForEvent(
        runner.pendingQuestionDelivery,
        eventRoomId,
        event.room_seq,
        {
          currentDecisionId: nextPendingCard?.decisionId,
          allowSelf: false,
          initialOutboundSynced: runner.initialOutboundSynced,
        },
      )
    ) {
      runner.pendingQuestionDelivery = undefined;
    }
    if (postAttempt.writtenCard) {
      await reconcileConcurrentPendingCardChange(
        runner,
        ctx,
        eventRoomId,
        postAttempt.writtenCard,
      );
    }
  }
  return isRunnerActive(runner, eventRoomId);
}
