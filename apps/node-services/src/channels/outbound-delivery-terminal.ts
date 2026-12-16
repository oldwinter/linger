import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import {
  isConfirmedNotSentOutcome,
  isRunnerActive,
  recordRunnerSendFailureRateLimitState,
  sendTextWithRetry,
  stripActiveCardRef,
  stripTransientOutboundProgressFields,
  withInFlightOutboundProgress,
  type OutboundDeliveryContext,
  type OutboundEventProgress,
  type OutboundInFlightIntent,
  type OutboundRunnerState,
  type OutboundSendFailure,
} from "./outbound-delivery-helpers.js";
import {
  buildConflictDeps,
  buildIntentRoomCas,
  buildPendingCheckpointProgress,
  clearAbortedOutboundIntent,
  type OutboundRoomCasFields,
} from "./outbound-delivery-wal.js";
import {
  handleOutboundIntentConflict,
  reportStatusDetailedOrFallback,
} from "./outbound-intent-ledger.js";
import { isQuestionDeliveryProtectedForEvent } from "./pending-card-codec.js";
import {
  isPendingCardNewerThanEventSeq,
  shouldClearSupersededPendingCardAtWatermark,
} from "./supervisor-room-state.js";
import type { InternalIMChannelOutboundEvent } from "./teamhub-client.js";

/**
 * Settles a decision card event whose TeamHub decision is already closed,
 * atomically clearing any pre-transition active card, `active_card_ref`,
 * `pending_question_delivery`, and `pending_card_transition` before advancing
 * the outbound watermark.
 */
export async function settleClosedOutboundDecisionCard(
  runner: OutboundRunnerState,
  event: InternalIMChannelOutboundEvent,
  ctx: OutboundDeliveryContext,
  eventRoomId: string,
  nextPendingCard: PendingCardState,
  params: {
    readonly progress: OutboundEventProgress | undefined;
    readonly deferredWatermark: boolean;
    readonly hasAdvancedQuestionWal: boolean;
    readonly hasOlderSupersededCard: boolean;
    readonly roomCas: OutboundRoomCasFields;
  },
): Promise<boolean> {
  const matchesPendingTransition = Boolean(
    runner.pendingCardTransition &&
    runner.pendingCardTransition.roomId === eventRoomId &&
    (runner.pendingCardTransition.decisionId === nextPendingCard.decisionId ||
      runner.pendingCardTransition.roomSeq <= event.room_seq),
  );
  const hadDispatchProgress = Boolean(
    params.progress &&
    (params.progress.cardSent || params.progress.sentChunks > 0),
  );
  const clearUnconditionally =
    matchesPendingTransition ||
    hadDispatchProgress ||
    params.hasAdvancedQuestionWal ||
    params.hasOlderSupersededCard;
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
    ...(params.deferredWatermark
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
    ...params.roomCas,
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
  if (params.deferredWatermark) {
    runner.outboundProgress = undefined;
    runner.armedCardProgressKey = undefined;
    if (
      runner.pendingCardTransition &&
      runner.pendingCardTransition.roomId === eventRoomId &&
      (runner.pendingCardTransition.decisionId === nextPendingCard.decisionId ||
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

/**
 * Suspends an uncertain cold-start `dispatching_question` WAL without
 * duplicating Q1 or Q2 and notifies the user to finish in Linger.
 */
export async function suspendUncertainOutboundQuestionWal(
  runner: OutboundRunnerState,
  event: InternalIMChannelOutboundEvent,
  ctx: OutboundDeliveryContext,
  eventRoomId: string,
  nextPendingCard: PendingCardState,
  deferredWatermark: boolean,
  roomCas: OutboundRoomCasFields,
): Promise<boolean> {
  ctx.logger.log("warn", "channels.outbound_question_wal_uncertain_suspended", {
    binding_id: runner.bindingId,
    room_seq: event.room_seq,
    decision_id: nextPendingCard.decisionId,
    step_index: runner.pendingQuestionDelivery?.stepIndex,
  });
  const ok = await ctx.teamHub.reportStatus(runner.bindingId, {
    ...roomCas,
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

/**
 * Permanently skips a rejected outbound event, atomically clearing any
 * superseded active pending card, active_card_ref, and pending_question_delivery
 * before advancing the outbound watermark under exact `expected_outbound_intent_id` CAS.
 */
export async function skipPermanentlyRejectedOutboundEvent(
  runner: OutboundRunnerState,
  event: InternalIMChannelOutboundEvent,
  ctx: OutboundDeliveryContext,
  eventRoomId: string,
  failure: OutboundSendFailure,
  options: {
    readonly nextPendingCard: PendingCardState | undefined;
    readonly skipCardSend: boolean;
    readonly deferredWatermark: boolean;
    readonly adapterStatePatch: Record<string, unknown> | undefined;
    readonly roomCas: OutboundRoomCasFields;
    readonly progress?: OutboundEventProgress | undefined;
    readonly activeIntent?: OutboundInFlightIntent | undefined;
  },
): Promise<boolean> {
  const {
    nextPendingCard,
    skipCardSend,
    deferredWatermark,
    adapterStatePatch,
    roomCas,
    progress,
    activeIntent,
  } = options;
  const intent = progress?.inFlightIntent ?? activeIntent;
  if (!isRunnerActive(runner, eventRoomId)) {
    if (
      deferredWatermark &&
      progress &&
      intent &&
      isConfirmedNotSentOutcome(failure)
    ) {
      await clearAbortedOutboundIntent(
        runner,
        ctx,
        eventRoomId,
        progress.inFlightIntent
          ? progress
          : withInFlightOutboundProgress(progress, intent),
        true,
        adapterStatePatch,
        roomCas,
      );
    }
    return false;
  }
  ctx.logger.log("warn", "channels.outbound_message_permanently_rejected", {
    binding_id: runner.bindingId,
    room_seq: event.room_seq,
    ...(event.message_id ? { message_id: event.message_id } : {}),
    error_code: failure.errorCode,
  });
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
  recordRunnerSendFailureRateLimitState(runner, failure);
  const baseCas = intent ? buildIntentRoomCas(intent, roomCas) : roomCas;
  const outcome = await reportStatusDetailedOrFallback(
    ctx.teamHub,
    runner.bindingId,
    {
      ...baseCas,
      ...(deferredWatermark && intent?.intentId
        ? { expected_outbound_intent_id: intent.intentId }
        : {}),
      ...(clearSupersededCard ? { clear_pending_card: true } : {}),
      ...(deferredWatermark ? { outbound_room_seq: event.room_seq } : {}),
      ...(failure.runtimeStatus
        ? { runtime_status: failure.runtimeStatus }
        : {}),
      runtime_error_code: failure.errorCode,
      ...(Object.keys(skipPatch).length > 0
        ? { adapter_state_patch: skipPatch }
        : {}),
    },
  );
  if (outcome.ok) {
    if (intent?.intentId) {
      ctx.intentLedger?.clearIntent(runner.bindingId, intent.intentId);
    }
    if (!isRunnerActive(runner, eventRoomId)) return false;
  } else {
    if (outcome.reason === "conflict") {
      await handleOutboundIntentConflict(
        runner,
        buildConflictDeps(runner, ctx),
        {
          intentId: intent?.intentId,
          roomId: intent?.roomId ?? eventRoomId,
          roomSeq: event.room_seq,
          roomEpoch: baseCas.expected_outbound_room_epoch,
          source: "permanent_rejection_skip",
        },
      );
      return false;
    }
    if (
      outcome.reason === "uncertain" &&
      deferredWatermark &&
      progress &&
      intent?.intentId &&
      isConfirmedNotSentOutcome(failure)
    ) {
      const cleaned = stripTransientOutboundProgressFields(progress);
      const effectiveEpoch = baseCas.expected_outbound_room_epoch;
      ctx.intentLedger?.recordPending({
        kind: "zero_post_revoke",
        bindingId: runner.bindingId,
        intentId: intent.intentId,
        roomId: intent.roomId,
        roomSeq: intent.roomSeq,
        roomEpoch: effectiveEpoch,
        confirmedProgress: cleaned,
        ...(adapterStatePatch ? { adapterStatePatch } : {}),
      });
      runner.outboundProgress = buildPendingCheckpointProgress(
        cleaned,
        intent.intentId,
        effectiveEpoch,
        adapterStatePatch,
      );
    }
    return false;
  }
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
}
