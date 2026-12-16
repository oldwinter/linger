import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import {
  extractActiveCardRef,
  isConfirmedNotSentOutcome,
  isRunnerActive,
  reconcileConcurrentPendingCardChange,
  recordRunnerSendFailureRateLimitState,
  sendTextWithRetry,
  stripActiveCardRef,
  stripTransientOutboundProgressFields,
  syncRecoveredActiveCardRefToAdapter,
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
  reconcileForeignIntentWatchForRunner,
} from "./outbound-intent-conflict.js";
export { reconcileForeignIntentWatchForRunner };
import {
  buildOutboundIntentSettlementReport,
  classifyDbCardForOwnConflictSettlement,
  reportStatusDetailedOrFallback,
  syncAuthoritativePostSettlementCardState,
  type PendingOutboundIntentSettlement,
  type RecordPendingOutboundIntentInput,
} from "./outbound-intent-ledger.js";
import {
  isPendingCardAlreadyAdvanced,
  isQuestionDeliveryProtectedForEvent,
  parsePendingCardState,
  parsePendingCardTransition,
  readPendingCardOriginMeta,
  type PendingCardTransition,
} from "./pending-card-codec.js";
import {
  isPendingCardNewerThanEventSeq,
  shouldClearSupersededPendingCardAtWatermark,
} from "./supervisor-room-state.js";
import type {
  InternalIMChannelBinding,
  InternalIMChannelOutboundEvent,
  StatusReportOutcome,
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
  const preEpoch = runner.outboundRoomEpoch;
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
  if (
    !isRunnerActive(runner, eventRoomId) ||
    runner.outboundRoomEpoch !== preEpoch
  ) {
    return false;
  }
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
 * Returns a provably superseded older card A decision ID ONLY when backed by
 * either an explicitly pre-captured `supersededCardId` persisted on B's
 * `pending_card_transition` (or passed directly from pre-send capture) OR
 * explicit older/foreign room origin metadata (`origin.roomId !== eventRoomId`
 * or `origin.roomSeq <= eventRoomSeq`).
 *
 * R14-P1-6 invariant: NEVER misclassify an unattributed or newer third-party
 * Card C (in `pendingCard` or `initialActiveCardRef`) as superseded Card A,
 * even when `cardPersisted === false` or B's transition is due after restart!
 */
export function resolveProvablySupersededOldCardId(
  runner: OutboundRunnerState,
  eventRoomId: string,
  eventRoomSeq: number,
  targetDecisionId: string,
  _cardPreviouslyPersisted?: boolean,
  explicitSupersededCardId?: string,
): string | undefined {
  const matchingTransition =
    runner.pendingCardTransition &&
    runner.pendingCardTransition.roomId === eventRoomId &&
    runner.pendingCardTransition.decisionId === targetDecisionId &&
    runner.pendingCardTransition.roomSeq <= eventRoomSeq
      ? runner.pendingCardTransition
      : undefined;
  const capturedSupersededId =
    explicitSupersededCardId?.trim() ||
    matchingTransition?.supersededCardId?.trim() ||
    undefined;
  const localCard = runner.pendingCard;
  if (
    localCard &&
    localCard.decisionId !== targetDecisionId &&
    !isPendingCardNewerThanEventSeq(runner, eventRoomId, eventRoomSeq)
  ) {
    const origin = readPendingCardOriginMeta(localCard);
    const provenOlderByOrigin = Boolean(
      (origin.roomId && origin.roomId !== eventRoomId) ||
      (origin.roomSeq !== undefined && origin.roomSeq <= eventRoomSeq),
    );
    const matchesCaptured = Boolean(
      capturedSupersededId && localCard.decisionId === capturedSupersededId,
    );
    if (provenOlderByOrigin || matchesCaptured) {
      return localCard.decisionId;
    }
    return undefined;
  }
  if (
    capturedSupersededId &&
    capturedSupersededId !== targetDecisionId &&
    !localCard
  ) {
    const localRefDecisionId =
      typeof runner.initialActiveCardRef?.decisionId === "string" &&
      runner.initialActiveCardRef.decisionId.trim()
        ? runner.initialActiveCardRef.decisionId.trim()
        : undefined;
    if (!localRefDecisionId || localRefDecisionId === capturedSupersededId) {
      return capturedSupersededId;
    }
  }
  return undefined;
}

/**
 * Settles a decision card event whose TeamHub decision is already closed,
 * strictly scoping card/ref clearing to either an explicitly proven older
 * superseded card A or this closed card B (never unconditionally wiping a
 * newer third-party Card C on replay or 503 recovery), and syncing any
 * SQL-preserved authoritative `active_card_ref` back to local and adapter state.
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
    readonly supersededDecisionId?: string | undefined;
    readonly roomCas: OutboundRoomCasFields;
  },
): Promise<boolean> {
  const preRoomId = runner.roomId;
  const preEpoch = runner.outboundRoomEpoch;
  const supersededOldCardId =
    params.supersededDecisionId?.trim() ||
    (params.hasOlderSupersededCard
      ? resolveProvablySupersededOldCardId(
          runner,
          eventRoomId,
          event.room_seq,
          nextPendingCard.decisionId,
          Boolean(params.progress?.cardPersisted),
        )
      : undefined);
  const clearTargetDecisionId =
    supersededOldCardId ?? nextPendingCard.decisionId;
  const localCardIsNewerThirdParty = Boolean(
    runner.pendingCard &&
    runner.pendingCard.decisionId !== nextPendingCard.decisionId &&
    runner.pendingCard.decisionId !== supersededOldCardId,
  );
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
  const localRefDecisionId =
    typeof runner.initialActiveCardRef?.decisionId === "string" &&
    runner.initialActiveCardRef.decisionId.trim()
      ? runner.initialActiveCardRef.decisionId.trim()
      : undefined;
  const localRefIsNewerThirdParty = Boolean(
    localRefDecisionId &&
    localRefDecisionId !== nextPendingCard.decisionId &&
    localRefDecisionId !== supersededOldCardId,
  );
  const localRefMatchesTarget = localRefDecisionId === clearTargetDecisionId;
  // NEVER emit an unconditional active_card_ref clear without a proven target
  // decision ID: clear_pending_card_decision_id is ALWAYS scoped to
  // clearTargetDecisionId (proven A or self B) so SQL CAS protects any newer C,
  // and unattributed C in either pendingCard or initialActiveCardRef is NEVER
  // targeted for clearing.
  const clearActiveCard =
    !localCardIsNewerThirdParty &&
    !localRefIsNewerThirdParty &&
    (supersededOldCardId !== undefined ||
      runner.pendingCard?.decisionId === nextPendingCard.decisionId ||
      localRefMatchesTarget ||
      matchesPendingTransition ||
      hadDispatchProgress ||
      params.hasAdvancedQuestionWal);
  const clearMatchingQuestionDelivery =
    (supersededOldCardId !== undefined ||
      matchesPendingTransition ||
      hadDispatchProgress ||
      params.hasAdvancedQuestionWal ||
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
  const armedInFlight = params.progress?.inFlightIntent;
  const pendingCheckpointIntentId =
    params.progress?.checkpointPersistPending &&
    params.progress.pendingCheckpointIntentId
      ? params.progress.pendingCheckpointIntentId
      : undefined;
  const pendingAmbigIntentId =
    params.progress?.ambiguousPersistPending &&
    params.progress.ambiguousIntentId
      ? params.progress.ambiguousIntentId
      : undefined;
  const ownedIntentId =
    armedInFlight?.intentId ??
    pendingCheckpointIntentId ??
    pendingAmbigIntentId;
  const ownedIntentRoomId =
    armedInFlight?.roomId ?? params.progress?.roomId ?? eventRoomId;
  const ownedIntentRoomSeq =
    armedInFlight?.roomSeq ?? params.progress?.roomSeq ?? event.room_seq;
  const ownedIntentRoomEpoch =
    armedInFlight?.roomEpoch ??
    (pendingCheckpointIntentId
      ? params.progress?.pendingCheckpointRoomEpoch
      : undefined) ??
    params.roomCas.expected_outbound_room_epoch;

  if (
    ownedIntentId &&
    ctx.intentLedger &&
    !ctx.intentLedger.hasOwnedIntentProof(
      runner.bindingId,
      ownedIntentId,
      ownedIntentRoomId,
      ownedIntentRoomEpoch,
    )
  ) {
    // R15-P1-2/R15-P1-3: Never clear an unproven foreign writer's intent.
    ctx.intentLedger.markForeignIntentWatch({
      bindingId: runner.bindingId,
      foreignIntentId: ownedIntentId,
      roomId: ownedIntentRoomId,
      roomSeq: ownedIntentRoomSeq,
      roomEpoch: ownedIntentRoomEpoch,
    });
    runner.foreignIntentWatch = {
      intentId: ownedIntentId,
      roomId: ownedIntentRoomId,
      roomSeq: ownedIntentRoomSeq,
      ...(ownedIntentRoomEpoch !== undefined
        ? { roomEpoch: ownedIntentRoomEpoch }
        : {}),
    };
    runner.outboundProgress = undefined;
    runner.armedCardProgressKey = undefined;
    ctx.scheduleRetry?.(
      runner,
      ctx.intentLedger.nextForeignIntentWatchDelayMs(runner.bindingId),
    );
    return false;
  }

  const effectiveCas: OutboundRoomCasFields = ownedIntentId
    ? {
        outbound_room_id: ownedIntentRoomId,
        expected_outbound_room_id: ownedIntentRoomId,
        ...(ownedIntentRoomEpoch !== undefined
          ? { expected_outbound_room_epoch: ownedIntentRoomEpoch }
          : {}),
      }
    : params.roomCas;
  const hasNewerLocalProgress = Boolean(
    !ownedIntentId &&
    runner.outboundProgress &&
    runner.outboundProgress.roomId === eventRoomId &&
    runner.outboundProgress.roomSeq > event.room_seq,
  );
  const clearOutboundProgress = Boolean(
    params.deferredWatermark && !hasNewerLocalProgress,
  );
  const closedPatch: Record<string, unknown> = {
    ...(clearOutboundProgress
      ? {
          outbound_progress: null,
          ...(!hasNewerTransition ? { pending_card_transition: null } : {}),
        }
      : params.deferredWatermark && !hasNewerTransition
        ? { pending_card_transition: null }
        : {}),
    ...(clearMatchingQuestionDelivery
      ? { pending_question_delivery: null }
      : {}),
    ...(clearActiveCard ? { active_card_ref: null } : {}),
  };
  const matchesOriginalRoomEpoch = (): boolean =>
    isRunnerActive(runner, eventRoomId) &&
    runner.roomId === preRoomId &&
    runner.outboundRoomEpoch === preEpoch;
  const outcome = await reportStatusDetailedOrFallback(
    ctx.teamHub,
    runner.bindingId,
    {
      ...effectiveCas,
      ...(ownedIntentId ? { expected_outbound_intent_id: ownedIntentId } : {}),
      outbound_room_seq: event.room_seq,
      clear_pending_card: true,
      clear_pending_card_decision_id: clearTargetDecisionId,
      ...(Object.keys(closedPatch).length > 0
        ? { adapter_state_patch: closedPatch }
        : {}),
    },
  );
  if (!outcome.ok) {
    if (outcome.reason === "conflict") {
      const conflictOutcome = await handleOutboundIntentConflict(
        runner,
        buildConflictDeps(runner, ctx),
        {
          ...(ownedIntentId ? { intentId: ownedIntentId } : {}),
          roomId: ownedIntentRoomId,
          roomSeq: ownedIntentRoomSeq,
          roomEpoch: effectiveCas.expected_outbound_room_epoch,
          source: "settle_closed_card",
          ...(ownedIntentId
            ? {
                ownFallback: {
                  decisionId: nextPendingCard.decisionId,
                  ...(supersededOldCardId
                    ? { supersededDecisionId: supersededOldCardId }
                    : {}),
                  ...(params.deferredWatermark
                    ? {
                        advanceWatermarkSeq: event.room_seq,
                        clearOutboundProgress: true,
                      }
                    : {}),
                  ...(params.deferredWatermark && !hasNewerTransition
                    ? { clearTransition: true }
                    : {}),
                  ...(clearMatchingQuestionDelivery
                    ? { clearStaleQuestionDelivery: true }
                    : {}),
                  ...(params.progress
                    ? {
                        confirmedProgress: stripTransientOutboundProgressFields(
                          params.progress,
                        ),
                      }
                    : {}),
                },
                onOwnIntentDetected: (
                  binding,
                  ownIntent,
                  expectedLedgerEntry,
                ) =>
                  settleOwnCardIntentAfterConflict(
                    runner,
                    event,
                    ctx,
                    eventRoomId,
                    nextPendingCard,
                    binding,
                    ownIntent,
                    {
                      mode: "post_commit",
                      deferredWatermark: params.deferredWatermark,
                      roomCas: effectiveCas,
                      nonCardAdapterStatePatch: undefined,
                      persistedProgress: params.progress,
                      clearTransition:
                        params.deferredWatermark && !hasNewerTransition,
                      clearStaleQuestionDelivery: clearMatchingQuestionDelivery,
                      supersededDecisionId: supersededOldCardId,
                      expectedLedgerEntry,
                    },
                  ),
              }
            : {}),
        },
      );
      if (conflictOutcome === "settled_own_intent") {
        return matchesOriginalRoomEpoch();
      }
    }
    return false;
  }
  if (ownedIntentId) {
    ctx.intentLedger?.clearIntentForRoomEpoch(
      runner.bindingId,
      ownedIntentId,
      ownedIntentRoomId,
      effectiveCas.expected_outbound_room_epoch,
    );
  }
  if (!matchesOriginalRoomEpoch()) {
    return false;
  }
  runner.outboundSeq = Math.max(runner.outboundSeq, event.room_seq);
  if (clearOutboundProgress) {
    runner.outboundProgress = undefined;
    runner.armedCardProgressKey = undefined;
  }
  if (params.deferredWatermark) {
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
  if (clearActiveCard || outcome.cardStateAuthoritative) {
    const clearedDecisionIds = new Set<string>([
      nextPendingCard.decisionId,
      clearTargetDecisionId,
    ]);
    await syncAuthoritativePostSettlementCardState(runner, outcome, {
      expectedRoomId: eventRoomId,
      expectedRoomEpoch: preEpoch,
      isStillValid: matchesOriginalRoomEpoch,
      attemptedCardClear: clearActiveCard,
      clearedDecisionIds,
      preserveFallbackCard:
        localCardIsNewerThirdParty || localRefIsNewerThirdParty,
      teamHub: ctx.teamHub,
    });
  }
  return matchesOriginalRoomEpoch();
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
  const preEpoch = runner.outboundRoomEpoch;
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
  if (
    !ok ||
    !isRunnerActive(runner, eventRoomId) ||
    runner.outboundRoomEpoch !== preEpoch
  ) {
    return false;
  }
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
  const preEpoch = runner.outboundRoomEpoch;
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
      ctx.intentLedger?.clearIntentForRoomEpoch(
        runner.bindingId,
        intent.intentId,
        intent.roomId,
        baseCas.expected_outbound_room_epoch,
      );
    }
    if (
      !isRunnerActive(runner, eventRoomId) ||
      runner.outboundRoomEpoch !== preEpoch
    ) {
      return false;
    }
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
    readonly expectedLedgerEntry?: PendingOutboundIntentSettlement | undefined;
    readonly onSettled?: (settledProgress: OutboundEventProgress) => void;
  },
): Promise<"settled" | "deferred" | "conflict"> {
  const ownIntentId = ownIntent.intentId?.trim();
  if (!ownIntentId) {
    ctx.scheduleRetry?.(runner, 250);
    return "deferred";
  }
  const preRoomId = runner.roomId;
  const preEpoch = runner.outboundRoomEpoch;
  const effectiveCas = buildIntentRoomCas(ownIntent, options.roomCas);
  const effectiveEpoch = effectiveCas.expected_outbound_room_epoch;
  const matchesOriginalRoomEpoch = (): boolean =>
    isRunnerActive(runner, eventRoomId) &&
    runner.roomId === ownIntent.roomId &&
    runner.roomId === preRoomId &&
    runner.outboundRoomEpoch === preEpoch &&
    (effectiveEpoch === undefined ||
      runner.outboundRoomEpoch === undefined ||
      runner.outboundRoomEpoch === effectiveEpoch);
  const isLedgerEntryStillValid = (): boolean => {
    if (!ctx.intentLedger) return true;
    if (options.expectedLedgerEntry) {
      return ctx.intentLedger.verifyEntryCurrentWithDisk(
        runner.bindingId,
        options.expectedLedgerEntry,
      );
    }
    return !ctx.intentLedger.isWatchingForeignIntent(runner.bindingId);
  };
  if (!matchesOriginalRoomEpoch() || !isLedgerEntryStillValid()) {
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
      if (!matchesOriginalRoomEpoch() || !isLedgerEntryStillValid()) {
        return "deferred";
      }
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
    const ledgerCleared = ctx.intentLedger
      ? options.expectedLedgerEntry
        ? ctx.intentLedger.clearEntryIfMatches(
            runner.bindingId,
            options.expectedLedgerEntry,
          )
        : ctx.intentLedger.clearIntentForRoomEpoch(
            runner.bindingId,
            ownIntentId,
            ownIntent.roomId,
            effectiveEpoch,
          )
      : true;
    // Strict post-await room/epoch & ledger-identity invariant: if the runner
    // switched rooms/epochs (e.g. R1 -> R2/tok2) or the ledger entry was
    // superseded while settlement was in flight, abort with ZERO state writes
    // so R1's watermark can NEVER pollute R2!
    if (!ledgerCleared || !matchesOriginalRoomEpoch()) {
      return "deferred";
    }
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
    const clearedDecisionIds = new Set<string>([nextPendingCard.decisionId]);
    if (closedDecisionId) clearedDecisionIds.add(closedDecisionId);
    const shouldSyncCard =
      advancedInDb ||
      clearClosedDecision ||
      outcome.cardStateAuthoritative ||
      Boolean(dbCard && dbCard.decisionId !== nextPendingCard.decisionId);
    if (shouldSyncCard) {
      await syncAuthoritativePostSettlementCardState(runner, outcome, {
        expectedRoomId: ownIntent.roomId,
        expectedRoomEpoch: preEpoch,
        isStillValid: matchesOriginalRoomEpoch,
        attemptedCardClear: clearClosedDecision && !preserveDbCard,
        clearedDecisionIds,
        preserveFallbackCard: advancedInDb || preserveDbCard,
        fallbackBinding: binding,
        teamHub: ctx.teamHub,
      });
      if (!matchesOriginalRoomEpoch()) {
        return "deferred";
      }
    }
    options.onSettled?.(baseCardProgress);
    return "settled";
  }
  if (outcome.reason === "conflict") {
    return "conflict";
  }
  if (outcome.reason === "not_found" || outcome.reason === "invalid") {
    if (ctx.intentLedger) {
      if (options.expectedLedgerEntry) {
        ctx.intentLedger.clearEntryIfMatches(
          runner.bindingId,
          options.expectedLedgerEntry,
        );
      } else {
        ctx.intentLedger.clearIntentForRoomEpoch(
          runner.bindingId,
          ownIntentId,
          ownIntent.roomId,
          effectiveEpoch,
        );
      }
    }
    ctx.reconcileBestEffort?.();
    return "deferred";
  }
  if (matchesOriginalRoomEpoch() && isLedgerEntryStillValid()) {
    ctx.intentLedger?.promoteOwnConflictToPendingWrite(
      settlementInput,
      options.expectedLedgerEntry,
    );
    if (options.mode === "card_persist") {
      runner.outboundProgress = buildPendingCheckpointProgress(
        baseCardProgress,
        ownIntentId,
        effectiveEpoch,
        cleanNonCardPatch,
      );
    }
  }
  ctx.scheduleRetry?.(runner, 250);
  return "deferred";
}

/**
 * Handles an HTTP 409 conflict on `card_persist` or `post_commit`, wiring
 * persisted `ownFallback` metadata and the dedicated `settleOwnCardIntentAfterConflict`
 * callback when this process still owns the armed `inFlightIntent`.
 */
export function handleOutboundCardCommitConflict(
  runner: OutboundRunnerState,
  event: InternalIMChannelOutboundEvent,
  ctx: OutboundDeliveryContext,
  eventRoomId: string,
  options: {
    readonly mode: "card_persist" | "post_commit";
    readonly intentId: string | undefined;
    readonly roomEpoch: number | undefined;
    readonly nextPendingCard: PendingCardState | undefined;
    readonly supersededPreCardDecisionId: string | undefined;
    readonly deferredWatermark: boolean;
    readonly roomCas: OutboundRoomCasFields;
    readonly adapterStatePatch: Record<string, unknown> | undefined;
    readonly persistedProgress: OutboundEventProgress | undefined;
    readonly clearTransition: boolean;
    readonly clearStaleQuestionDelivery: boolean;
    readonly onSettled?: (settledProgress: OutboundEventProgress) => void;
  },
) {
  const { nextPendingCard, intentId } = options;
  return handleOutboundIntentConflict(runner, buildConflictDeps(runner, ctx), {
    intentId,
    roomId: eventRoomId,
    roomSeq: event.room_seq,
    roomEpoch: options.roomEpoch,
    source: options.mode,
    ...(nextPendingCard && intentId
      ? {
          ownFallback: {
            decisionId: nextPendingCard.decisionId,
            ...(options.supersededPreCardDecisionId
              ? { supersededDecisionId: options.supersededPreCardDecisionId }
              : {}),
            ...(options.mode === "post_commit" && options.deferredWatermark
              ? {
                  advanceWatermarkSeq: event.room_seq,
                  clearOutboundProgress: true,
                }
              : {}),
            ...(options.clearTransition ? { clearTransition: true } : {}),
            ...(options.clearStaleQuestionDelivery
              ? { clearStaleQuestionDelivery: true }
              : {}),
            ...(options.mode === "card_persist" && options.persistedProgress
              ? { confirmedProgress: options.persistedProgress }
              : {}),
          },
          onOwnIntentDetected: (binding, ownIntent, expectedLedgerEntry) =>
            settleOwnCardIntentAfterConflict(
              runner,
              event,
              ctx,
              eventRoomId,
              nextPendingCard,
              binding,
              ownIntent,
              {
                mode: options.mode,
                deferredWatermark: options.deferredWatermark,
                roomCas: options.roomCas,
                nonCardAdapterStatePatch: options.adapterStatePatch,
                persistedProgress: options.persistedProgress,
                clearTransition: options.clearTransition,
                clearStaleQuestionDelivery: options.clearStaleQuestionDelivery,
                supersededDecisionId: options.supersededPreCardDecisionId,
                expectedLedgerEntry,
                ...(options.onSettled ? { onSettled: options.onSettled } : {}),
              },
            ),
        }
      : {}),
  });
}

/**
 * Captures the expected `pending_card_transition` WAL record (including any
 * pre-send `supersededCardId` captured ONLY before Card B is first sent, or
 * preserved from an existing matching transition for B).
 */
export function buildExpectedPendingCardTransition(params: {
  readonly runner: OutboundRunnerState;
  readonly eventRoomId: string;
  readonly roomSeq: number;
  readonly messageId: string | undefined;
  readonly deferredWatermark: boolean;
  readonly nextPendingCard: PendingCardState | undefined;
  readonly cardPreviouslySent: boolean;
  readonly cardPreviouslyPersisted: boolean;
}): {
  readonly capturedSupersededCardId: string | undefined;
  readonly expectedTransition: PendingCardTransition | undefined;
} {
  const {
    runner,
    eventRoomId,
    roomSeq,
    messageId,
    deferredWatermark,
    nextPendingCard,
    cardPreviouslySent,
    cardPreviouslyPersisted,
  } = params;
  const existingMatching =
    runner.pendingCardTransition &&
    runner.pendingCardTransition.roomId === eventRoomId &&
    runner.pendingCardTransition.roomSeq === roomSeq &&
    runner.pendingCardTransition.decisionId === nextPendingCard?.decisionId
      ? runner.pendingCardTransition
      : undefined;
  const capturedSupersededCardId =
    existingMatching?.supersededCardId ??
    (!existingMatching &&
    !cardPreviouslySent &&
    !cardPreviouslyPersisted &&
    nextPendingCard &&
    runner.pendingCard &&
    runner.pendingCard.decisionId !== nextPendingCard.decisionId &&
    !isPendingCardNewerThanEventSeq(runner, eventRoomId, roomSeq)
      ? runner.pendingCard.decisionId
      : undefined);
  const expectedTransition: PendingCardTransition | undefined =
    deferredWatermark && nextPendingCard
      ? {
          roomId: eventRoomId,
          roomSeq,
          decisionId: nextPendingCard.decisionId,
          version: nextPendingCard.version,
          cardKind: nextPendingCard.kind,
          ...(nextPendingCard.kind === "question"
            ? { stepIndex: nextPendingCard.currentIndex }
            : {}),
          ...(messageId ? { messageId } : {}),
          ...(capturedSupersededCardId
            ? { supersededCardId: capturedSupersededCardId }
            : {}),
        }
      : undefined;
  return { capturedSupersededCardId, expectedTransition };
}

/**
 * Resolves whether the final watermark/card commit should clear a provably
 * superseded card and the exact scoped `clear_pending_card_decision_id`,
 * strictly protecting unattributed or newer third-party Card C.
 */
export function resolvePostCommitSupersededCardPlan(params: {
  readonly runner: OutboundRunnerState;
  readonly eventRoomId: string;
  readonly roomSeq: number;
  readonly nextPendingCard: PendingCardState | undefined;
  readonly hasAtomicPendingCard: boolean;
  readonly cardPersisted: boolean;
  readonly cardPreviouslyPersisted: boolean;
  readonly resumeClosedCardTrailingMedia: boolean;
  readonly supersededPreCardDecisionId: string | undefined;
  readonly capturedSupersededCardId: string | undefined;
  readonly nonCardClearCard: boolean;
}): {
  readonly clearSupersededPreCard: boolean;
  readonly clearClosedResumedCard: boolean;
  readonly clearSupersededCard: boolean;
  readonly clearScopedDecisionId: string | undefined;
} {
  const {
    runner,
    eventRoomId,
    roomSeq,
    nextPendingCard,
    hasAtomicPendingCard,
    cardPersisted,
    cardPreviouslyPersisted,
    resumeClosedCardTrailingMedia,
    supersededPreCardDecisionId,
    capturedSupersededCardId,
    nonCardClearCard,
  } = params;
  const hasNewerActiveCard = Boolean(
    nextPendingCard &&
    runner.pendingCard &&
    runner.pendingCard.decisionId !== nextPendingCard.decisionId &&
    isPendingCardNewerThanEventSeq(runner, eventRoomId, roomSeq),
  );
  const provenSupersededPreCardId =
    nextPendingCard && !hasAtomicPendingCard && !hasNewerActiveCard
      ? (supersededPreCardDecisionId ??
        resolveProvablySupersededOldCardId(
          runner,
          eventRoomId,
          roomSeq,
          nextPendingCard.decisionId,
          cardPreviouslyPersisted,
          capturedSupersededCardId,
        ))
      : undefined;
  const localRefDecisionId =
    typeof runner.initialActiveCardRef?.decisionId === "string" &&
    runner.initialActiveCardRef.decisionId.trim()
      ? runner.initialActiveCardRef.decisionId.trim()
      : undefined;
  const localRefIsUnattributedThirdParty = Boolean(
    nextPendingCard &&
    localRefDecisionId &&
    localRefDecisionId !== nextPendingCard.decisionId &&
    localRefDecisionId !== provenSupersededPreCardId,
  );
  const clearSupersededPreCard = Boolean(
    nextPendingCard &&
    !hasAtomicPendingCard &&
    !hasNewerActiveCard &&
    !localRefIsUnattributedThirdParty &&
    (provenSupersededPreCardId !== undefined ||
      (runner.pendingCard === undefined && !cardPersisted)),
  );
  const clearClosedResumedCard = Boolean(
    resumeClosedCardTrailingMedia &&
    nextPendingCard &&
    runner.pendingCard?.decisionId === nextPendingCard.decisionId,
  );
  const clearSupersededCard =
    clearSupersededPreCard || clearClosedResumedCard || nonCardClearCard;
  const nonCardClearDecisionId = nonCardClearCard
    ? (runner.pendingCard?.decisionId ??
      (runner.pendingCardTransition &&
      runner.pendingCardTransition.roomId === eventRoomId &&
      runner.pendingCardTransition.roomSeq <= roomSeq
        ? runner.pendingCardTransition.supersededCardId
        : undefined))
    : undefined;
  const clearScopedDecisionId = clearClosedResumedCard
    ? nextPendingCard?.decisionId
    : clearSupersededPreCard
      ? (provenSupersededPreCardId ?? nextPendingCard?.decisionId)
      : nonCardClearDecisionId;
  return {
    clearSupersededPreCard,
    clearClosedResumedCard,
    clearSupersededCard,
    clearScopedDecisionId,
  };
}

/**
 * Applies local runner/adapter card, transition, and question-WAL cleanup
 * after a confirmed TeamHub post-delivery commit.
 */
export async function applyPostCommitLocalCardState(
  runner: OutboundRunnerState,
  event: InternalIMChannelOutboundEvent,
  ctx: OutboundDeliveryContext,
  eventRoomId: string,
  params: {
    readonly prePostEpoch: number | undefined;
    readonly nextPendingCard: PendingCardState | undefined;
    readonly supersededPreCardDecisionId: string | undefined;
    readonly postRes: StatusReportOutcome;
    readonly clearedSupersededCard: boolean;
    readonly clearedScopedDecisionId: string | undefined;
    readonly clearedClosedResumedCard: boolean;
    readonly clearedTransition: boolean;
    readonly clearedStaleQuestionDelivery: boolean;
    readonly writtenCard: PendingCardState | undefined;
    readonly writtenCardRef: Record<string, unknown> | undefined;
  },
): Promise<void> {
  const {
    prePostEpoch,
    nextPendingCard,
    supersededPreCardDecisionId,
    postRes,
    clearedSupersededCard,
    clearedScopedDecisionId,
    clearedClosedResumedCard,
    clearedTransition,
    clearedStaleQuestionDelivery,
    writtenCard,
    writtenCardRef,
  } = params;
  runner.armedCardProgressKey = undefined;
  if (
    clearedSupersededCard &&
    postRes.ok &&
    postRes.cardStateAuthoritative &&
    (postRes.pendingCard || postRes.activeCardRef)
  ) {
    const clearedIds = new Set<string>();
    if (nextPendingCard) clearedIds.add(nextPendingCard.decisionId);
    if (supersededPreCardDecisionId) {
      clearedIds.add(supersededPreCardDecisionId);
    }
    await syncAuthoritativePostSettlementCardState(runner, postRes, {
      expectedRoomId: eventRoomId,
      expectedRoomEpoch: prePostEpoch,
      isStillValid: () =>
        isRunnerActive(runner, eventRoomId) &&
        runner.outboundRoomEpoch === prePostEpoch,
      attemptedCardClear: true,
      clearedDecisionIds: clearedIds,
    });
  } else if (
    clearedSupersededCard &&
    runner.pendingCard &&
    (!clearedScopedDecisionId ||
      runner.pendingCard.decisionId === clearedScopedDecisionId) &&
    ((clearedClosedResumedCard &&
      nextPendingCard &&
      runner.pendingCard.decisionId === nextPendingCard.decisionId) ||
      ((!nextPendingCard ||
        runner.pendingCard.decisionId !== nextPendingCard.decisionId) &&
        !isPendingCardNewerThanEventSeq(runner, eventRoomId, event.room_seq)))
  ) {
    runner.pendingCard = undefined;
    runner.initialActiveCardRef = undefined;
    runner.adapter.syncPendingCard?.(undefined);
  }
  if (
    clearedTransition &&
    runner.pendingCardTransition &&
    runner.pendingCardTransition.roomId === eventRoomId &&
    runner.pendingCardTransition.roomSeq <= event.room_seq
  ) {
    runner.pendingCardTransition = undefined;
  }
  if (
    clearedStaleQuestionDelivery &&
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
  if (writtenCard) {
    syncRecoveredActiveCardRefToAdapter(runner, writtenCard, writtenCardRef);
    await reconcileConcurrentPendingCardChange(
      runner,
      ctx,
      eventRoomId,
      writtenCard,
    );
  }
}
