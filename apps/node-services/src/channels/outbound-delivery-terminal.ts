import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import {
  extractActiveCardRef,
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
import { handleOutboundIntentConflict } from "./outbound-intent-conflict.js";
import {
  buildOutboundIntentSettlementReport,
  classifyDbCardForOwnConflictSettlement,
  reportStatusDetailedOrFallback,
  type RecordPendingOutboundIntentInput,
} from "./outbound-intent-ledger.js";
import {
  isPendingCardAlreadyAdvanced,
  isQuestionDeliveryProtectedForEvent,
  parsePendingCardState,
  parsePendingCardTransition,
} from "./pending-card-codec.js";
import {
  isPendingCardNewerThanEventSeq,
  shouldClearSupersededPendingCardAtWatermark,
} from "./supervisor-room-state.js";
import type {
  InternalIMChannelBinding,
  InternalIMChannelOutboundEvent,
} from "./teamhub-client.js";

/**
 * Advances the outbound watermark at-most-once before sending on non-deferred
 * adapters (e.g. WeChat), atomically clearing any superseded pending card,
 * `active_card_ref`, and question WAL without disturbing newer open cards.
 */
export async function commitNonDeferredOutboundWatermark(
  runner: OutboundRunnerState,
  event: InternalIMChannelOutboundEvent,
  ctx: OutboundDeliveryContext,
  eventRoomId: string,
  options: {
    readonly nextPendingCard: PendingCardState | undefined;
    readonly skipCardSend: boolean;
    readonly roomCas: OutboundRoomCasFields;
  },
): Promise<boolean> {
  const { nextPendingCard, skipCardSend, roomCas } = options;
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
    ...roomCas,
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
  return true;
}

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

function readNumericCardStateVersion(
  card: Record<string, unknown> | undefined,
): number {
  if (!card) return 0;
  const raw = card.cardStateVersion ?? card.card_state_version;
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0
    ? raw
    : 0;
}

/**
 * Settles THIS process's own confirmed-2xx card `inFlightIntent` (`tok1`) when
 * TeamHub rejected the card backfill write with HTTP 409 because the decision
 * closed (or advanced/was superseded) concurrently while DB still holds our own
 * `tok1`. Clears `tok1` under exact `expected_outbound_intent_id` + room/epoch
 * CAS without resurrecting a closed decision, forging `active_card_ref`, or
 * misclassifying our own `tok1` as a foreign writer.
 */
export async function settleOwnCardIntentAfterConflict(
  runner: OutboundRunnerState,
  event: InternalIMChannelOutboundEvent,
  ctx: OutboundDeliveryContext,
  eventRoomId: string,
  nextPendingCard: PendingCardState,
  binding: InternalIMChannelBinding,
  ownIntent: OutboundInFlightIntent,
  options: {
    readonly mode: "card_persist" | "post_commit";
    readonly deferredWatermark: boolean;
    readonly roomCas: OutboundRoomCasFields;
    readonly nonCardAdapterStatePatch: Record<string, unknown> | undefined;
    readonly persistedProgress: OutboundEventProgress | undefined;
    readonly clearTransition: boolean;
    readonly clearStaleQuestionDelivery: boolean;
    readonly supersededDecisionId?: string | undefined;
    readonly onSettled?: (settledProgress: OutboundEventProgress) => void;
  },
): Promise<"settled" | "deferred" | "conflict"> {
  const ownIntentId = ownIntent.intentId?.trim();
  if (!ownIntentId) {
    ctx.scheduleRetry?.(runner, 250);
    return "deferred";
  }
  const dbCard = parsePendingCardState(binding.pending_card);
  const dbRef = extractActiveCardRef(binding.adapter_state);
  const dbTransition = parsePendingCardTransition(
    binding.adapter_state?.pending_card_transition,
  );
  const dbWatermark =
    !binding.outbound_room_id || binding.outbound_room_id === ownIntent.roomId
      ? binding.outbound_room_seq
      : 0;
  const advancedInDb = Boolean(
    dbCard && isPendingCardAlreadyAdvanced(dbCard, nextPendingCard),
  );
  let decisionClosed = false;
  if (!advancedInDb) {
    if (ctx.teamHub.checkDecisionOpen) {
      const openState = await ctx.teamHub.checkDecisionOpen(
        runner.bindingId,
        nextPendingCard.decisionId,
      );
      if (openState === "error") {
        ctx.scheduleRetry?.(runner, 250);
        return "deferred";
      }
      decisionClosed = openState === "closed";
    } else if (!dbCard || dbCard.decisionId !== nextPendingCard.decisionId) {
      decisionClosed = true;
    } else {
      const dbCsv = readNumericCardStateVersion(binding.pending_card);
      const localCsv = readNumericCardStateVersion(
        nextPendingCard as unknown as Record<string, unknown>,
      );
      decisionClosed = dbCsv === 0 || dbCsv <= localCsv;
    }
  }

  const clearClosedDecision = decisionClosed && !advancedInDb;
  const clearDecision = clearClosedDecision
    ? classifyDbCardForOwnConflictSettlement({
        dbCard,
        dbRef,
        dbTransition,
        dbWatermark,
        ownRoomId: ownIntent.roomId,
        ownRoomSeq: ownIntent.roomSeq,
        targetDecisionId: nextPendingCard.decisionId,
        supersededDecisionId: options.supersededDecisionId,
      })
    : undefined;
  const closedDecisionId = clearDecision?.clearDecisionId;
  const clearActiveCardRef = Boolean(clearDecision?.clearActiveCardRef);
  const preserveDbCard = Boolean(clearDecision?.preserveDbCard);
  const effectiveCas = buildIntentRoomCas(ownIntent, options.roomCas);
  const effectiveEpoch = effectiveCas.expected_outbound_room_epoch;
  const baseCardProgress: OutboundEventProgress =
    stripTransientOutboundProgressFields(
      options.persistedProgress
        ? {
            ...options.persistedProgress,
            cardSent: true,
            cardPersisted: true,
            cardStatePatch: undefined,
          }
        : {
            roomId: eventRoomId,
            roomSeq: event.room_seq,
            sentChunks: 0,
            cardSent: true,
            cardPersisted: true,
            sentHtmlAttachments: 0,
            sentDocuments: 0,
          },
    );
  const cleanNonCardPatch = stripActiveCardRef(
    options.nonCardAdapterStatePatch,
  );
  const settlementInput: RecordPendingOutboundIntentInput = {
    kind: "post_2xx_checkpoint",
    bindingId: runner.bindingId,
    intentId: ownIntentId,
    roomId: ownIntent.roomId,
    roomSeq: ownIntent.roomSeq,
    roomEpoch: effectiveEpoch,
    confirmedProgress: baseCardProgress,
    ...(cleanNonCardPatch ? { adapterStatePatch: cleanNonCardPatch } : {}),
    ...(options.mode === "post_commit" && options.deferredWatermark
      ? {
          advanceWatermarkSeq: event.room_seq,
          clearOutboundProgress: true,
        }
      : {}),
    ...(closedDecisionId ? { closedDecisionId } : {}),
    ...(options.clearTransition ? { clearTransition: true } : {}),
    ...(options.clearStaleQuestionDelivery
      ? { clearStaleQuestionDelivery: true }
      : {}),
    ...(clearActiveCardRef ? { clearActiveCardRef: true } : {}),
  };

  const report = buildOutboundIntentSettlementReport(settlementInput);
  const outcome = await reportStatusDetailedOrFallback(
    ctx.teamHub,
    runner.bindingId,
    report,
  );
  if (outcome.ok) {
    ctx.intentLedger?.clearIntentForRoomEpoch(
      runner.bindingId,
      ownIntentId,
      ownIntent.roomId,
      effectiveEpoch,
    );
    if (options.mode === "post_commit") {
      if (options.deferredWatermark) {
        runner.outboundSeq = Math.max(runner.outboundSeq, event.room_seq);
        runner.outboundProgress = undefined;
        runner.armedCardProgressKey = undefined;
      }
    } else {
      runner.outboundProgress = baseCardProgress;
      runner.armedCardProgressKey = undefined;
    }
    if (
      options.clearTransition &&
      runner.pendingCardTransition &&
      runner.pendingCardTransition.roomId === eventRoomId &&
      runner.pendingCardTransition.roomSeq <= event.room_seq
    ) {
      runner.pendingCardTransition = undefined;
    }
    if (options.clearStaleQuestionDelivery) {
      runner.pendingQuestionDelivery = undefined;
    }
    if (advancedInDb && dbCard) {
      runner.pendingCard = dbCard;
      runner.initialActiveCardRef = dbRef;
      runner.adapter.syncAdapterCardState?.(binding.adapter_state);
      runner.adapter.syncPendingCard?.(dbCard);
    } else if (clearClosedDecision && !preserveDbCard) {
      if (
        !runner.pendingCard ||
        runner.pendingCard.decisionId === nextPendingCard.decisionId ||
        (closedDecisionId && runner.pendingCard.decisionId === closedDecisionId)
      ) {
        runner.pendingCard = undefined;
        runner.initialActiveCardRef = undefined;
        runner.adapter.syncAdapterCardState?.({ active_card_ref: null });
        runner.adapter.syncPendingCard?.(undefined);
      }
    } else if (dbCard && dbCard.decisionId !== nextPendingCard.decisionId) {
      runner.pendingCard = dbCard;
      runner.initialActiveCardRef = dbRef;
      runner.adapter.syncAdapterCardState?.(binding.adapter_state);
      runner.adapter.syncPendingCard?.(dbCard);
    }
    options.onSettled?.(baseCardProgress);
    return "settled";
  }
  if (outcome.reason === "conflict") {
    return "conflict";
  }
  if (outcome.reason === "not_found" || outcome.reason === "invalid") {
    ctx.intentLedger?.clearIntentForRoomEpoch(
      runner.bindingId,
      ownIntentId,
      ownIntent.roomId,
      effectiveEpoch,
    );
    ctx.reconcileBestEffort?.();
    return "deferred";
  }
  ctx.intentLedger?.promoteOwnConflictToPendingWrite(settlementInput);
  if (options.mode === "card_persist") {
    runner.outboundProgress = buildPendingCheckpointProgress(
      baseCardProgress,
      ownIntentId,
      effectiveEpoch,
      cleanNonCardPatch,
    );
  }
  ctx.scheduleRetry?.(runner, 250);
  return "deferred";
}
