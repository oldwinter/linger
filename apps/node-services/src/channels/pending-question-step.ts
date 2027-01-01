import {
  channelText,
  type advancePendingCard,
  type PendingQuestionCardState,
} from "@linger/service-kit/channel-bridge";

import type { CardActionOutcome } from "./adapter.js";
import {
  captureOutboundRateLimitSnapshot,
  commitConditionalRateLimitClear,
  isAbortedSendOutcome,
  isAmbiguousDeliveryOutcome,
  isConfirmedNotSentOutcome,
  isPermanentSendRejection,
  recordRunnerSendFailureRateLimitState,
  resolveConditionalRateLimitClearFields,
  sendCardWithRetry,
  sendTextWithRetry,
  type OutboundEventProgress,
  type OutboundSendAuth,
} from "./outbound-delivery-helpers.js";
import {
  attachPendingCardOriginMeta,
  readPendingCardOriginMeta,
  serializePendingQuestionDeliveryProgress,
  type ExpectedPendingCardTarget,
  type PendingQuestionDeliveryProgress,
  type QuestionDeliveryWalTarget,
} from "./pending-card-codec.js";
import { reconcileQuestionCommitDiscrepancy } from "./pending-question-reconcile.js";
import {
  buildPinnedSameRoomCardClearCasFields,
  buildQuestionWalCasFields,
  buildRoomCasFields,
  canMutateOwnQuestionWal,
  clearZeroSendDispatchingQuestionWal,
  createQuestionChunkArmer,
  isOwnQuestionWalActive,
  isQuestionWalBlocked,
  markResumableQuestionWalOnAbort,
  persistQuestionChunkProgress,
  recordRoomCasSuccess,
  reportQuestionWalStatus,
  resolveCurrentCardRefPatch,
  resolveMatchingOutboundProgressForCard,
  type PendingCardReplyContext,
  type PendingCardReplyRunner,
} from "./pending-question-wal.js";
import {
  isPendingCardSuperseded,
  resolveQuestionDeliveryTargetForRunner,
} from "./supervisor-room-state.js";

export type NextQuestionStep = Extract<
  ReturnType<typeof advancePendingCard>,
  { readonly action: "next_question" }
>;

export interface PendingCardReplyResult {
  readonly handled: boolean;
  readonly patchPersisted: boolean;
  readonly outcomeKind?: CardActionOutcome;
}

/**
 * Advances a multi-step question card to its next question using two-phase
 * durable WAL checkpoints and SQL WAL-identity CAS.
 */
export async function handleNextQuestionStep(options: {
  readonly runner: PendingCardReplyRunner;
  readonly ctx: PendingCardReplyContext;
  readonly card: PendingQuestionCardState;
  readonly step: NextQuestionStep;
  readonly externalId: string;
  readonly adapterStatePatch: Record<string, unknown> | undefined;
  readonly expectedTarget: ExpectedPendingCardTarget | undefined;
  readonly cardRoomId: string | undefined;
  readonly effectiveSignal: AbortSignal | undefined;
}): Promise<PendingCardReplyResult> {
  const {
    runner,
    ctx,
    card,
    step,
    externalId,
    adapterStatePatch,
    expectedTarget,
    cardRoomId,
    effectiveSignal,
  } = options;
  const cardOrigin = readPendingCardOriginMeta(card);
  const initialRoomId = cardRoomId ?? cardOrigin.roomId ?? runner.roomId;
  const initialPersistedRoomId = runner.persistedOutboundRoomId;
  const initialRoomEpoch = runner.outboundRoomEpoch;
  if (ctx.teamHub.checkDecisionOpen) {
    const openState = await ctx.teamHub.checkDecisionOpen(
      runner.bindingId,
      card.decisionId,
      effectiveSignal,
    );
    if (openState === "error") {
      throw new Error("Could not check pending decision state");
    }
    if (openState === "closed") {
      const roomChanged = Boolean(
        (initialRoomId && runner.roomId && runner.roomId !== initialRoomId) ||
        (initialRoomId &&
          runner.persistedOutboundRoomId &&
          runner.persistedOutboundRoomId !== initialRoomId) ||
        (initialRoomEpoch !== undefined &&
          runner.outboundRoomEpoch !== undefined &&
          runner.outboundRoomEpoch !== initialRoomEpoch),
      );
      const cardReplaced = Boolean(
        (runner.pendingCard &&
          runner.pendingCard.decisionId !== card.decisionId) ||
        isPendingCardSuperseded(runner, card),
      );
      if (roomChanged || cardReplaced) {
        return expectedTarget
          ? { handled: false, patchPersisted: false, outcomeKind: "stale" }
          : { handled: false, patchPersisted: false };
      }
      if (runner.pendingCard?.decisionId === card.decisionId) {
        runner.pendingCard = undefined;
        runner.adapter.syncPendingCard?.(undefined);
      }
      const closeCasFields = buildPinnedSameRoomCardClearCasFields(
        initialRoomId,
        initialPersistedRoomId,
        initialRoomEpoch,
      );
      if (closeCasFields) {
        const ownWalForClosedCard =
          runner.pendingQuestionDelivery &&
          runner.pendingQuestionDelivery.decisionId === card.decisionId &&
          !runner.pendingQuestionDelivery.confirmedNotSent
            ? runner.pendingQuestionDelivery
            : undefined;
        if (ownWalForClosedCard) {
          const closedWalRes = await reportQuestionWalStatus(
            ctx.teamHub,
            runner.bindingId,
            {
              ...closeCasFields,
              ...buildQuestionWalCasFields(ownWalForClosedCard),
              clear_pending_card: true,
              clear_pending_card_decision_id: card.decisionId,
              adapter_state_patch: {
                active_card_ref: null,
                pending_question_delivery: null,
              },
            },
          );
          if (
            closedWalRes.ok &&
            isOwnQuestionWalActive(runner, ownWalForClosedCard)
          ) {
            runner.pendingQuestionDelivery = undefined;
          }
        } else {
          await ctx.teamHub.reportStatus(runner.bindingId, {
            ...closeCasFields,
            clear_pending_card: true,
            clear_pending_card_decision_id: card.decisionId,
            adapter_state_patch: { active_card_ref: null },
          });
        }
      }
      // Fall through so stale multi-question cards never swallow real chat.
      return { handled: false, patchPersisted: false };
    }
  }

  if (
    runner.pendingCard?.decisionId !== card.decisionId ||
    runner.pendingCard.version !== card.version ||
    runner.pendingCard.kind !== "question" ||
    runner.pendingCard.currentIndex !== card.currentIndex ||
    isPendingCardSuperseded(runner, card)
  ) {
    // Card was superseded or cleared while checkDecisionOpen was in flight.
    return expectedTarget
      ? { handled: false, patchPersisted: false, outcomeKind: "stale" }
      : { handled: false, patchPersisted: false };
  }

  // Deliver the next question prompt BEFORE advancing currentIndex so a
  // failed send never leaves the user answering an unseen question.
  // WAL protocol:
  // 1. Persist `dispatching_question` BEFORE any physical send (abort if WAL fails).
  // 2. Upgrade to `sent_question` immediately after physical send succeeds.
  // 3. If both receipt and final pending_card writes fail and the process restarts,
  //    detect the uncertain `dispatching_question` marker and suspend safely
  //    without blindly resending the same question step.
  const sendAuth: OutboundSendAuth = {
    ctx: {
      teamHub: ctx.teamHub,
      onBindingRevoked: ctx.onBindingRevoked,
    },
    ...(cardRoomId ? { eventRoomId: cardRoomId } : {}),
  };
  const matchingStepWal =
    runner.pendingQuestionDelivery &&
    runner.pendingQuestionDelivery.decisionId === card.decisionId &&
    runner.pendingQuestionDelivery.version === card.version &&
    runner.pendingQuestionDelivery.stepIndex === step.nextState.currentIndex
      ? runner.pendingQuestionDelivery
      : undefined;

  if (
    matchingStepWal &&
    matchingStepWal.phase === "dispatching_question" &&
    matchingStepWal.ambiguousDelivery
  ) {
    if (matchingStepWal.sourceExternalId !== externalId) {
      ctx.logger.log(
        "warn",
        "channels.next_question_wal_bound_to_other_event",
        {
          binding_id: runner.bindingId,
          decision_id: card.decisionId,
          step_index: step.nextState.currentIndex,
          wal_source_external_id: matchingStepWal.sourceExternalId,
          incoming_external_id: externalId,
          sent_chunks: matchingStepWal.sentChunks,
          ambiguous_delivery: true,
        },
      );
    } else {
      ctx.logger.log(
        "warn",
        "channels.next_question_ambiguous_delivery_paused",
        {
          binding_id: runner.bindingId,
          decision_id: card.decisionId,
          step_index: step.nextState.currentIndex,
          source_external_id: matchingStepWal.sourceExternalId,
          ...(matchingStepWal.ambiguousErrorCode
            ? { error_code: matchingStepWal.ambiguousErrorCode }
            : {}),
        },
      );
    }
    return { handled: true, patchPersisted: false, outcomeKind: "error" };
  }

  if (
    matchingStepWal &&
    matchingStepWal.phase === "dispatching_question" &&
    matchingStepWal.uncertainRestart
  ) {
    ctx.logger.log(
      "warn",
      "channels.next_question_dispatch_uncertain_suspended",
      {
        binding_id: runner.bindingId,
        decision_id: card.decisionId,
        step_index: step.nextState.currentIndex,
        source_external_id: matchingStepWal.sourceExternalId,
      },
    );
    const matchingProgress = resolveMatchingOutboundProgressForCard(
      runner,
      card,
    );
    const transitionForCard =
      runner.pendingCardTransition &&
      runner.pendingCardTransition.decisionId === card.decisionId &&
      runner.pendingCardTransition.version === card.version
        ? runner.pendingCardTransition
        : undefined;
    const settledProgress: OutboundEventProgress | undefined = matchingProgress
      ? {
          roomId: matchingProgress.roomId,
          roomSeq: matchingProgress.roomSeq,
          sentChunks: matchingProgress.sentChunks,
          cardSent: true,
          cardPersisted: true,
          ...(matchingProgress.cardPromptedAtMs !== undefined
            ? { cardPromptedAtMs: matchingProgress.cardPromptedAtMs }
            : {}),
          sentHtmlAttachments: matchingProgress.sentHtmlAttachments,
          sentDocuments: matchingProgress.sentDocuments,
        }
      : transitionForCard
        ? {
            roomId: transitionForCard.roomId,
            roomSeq: transitionForCard.roomSeq,
            sentChunks: 0,
            cardSent: true,
            cardPersisted: true,
            sentHtmlAttachments: 0,
            sentDocuments: 0,
          }
        : matchingStepWal.roomId &&
            matchingStepWal.roomSeq !== undefined &&
            matchingStepWal.roomSeq > runner.outboundSeq
          ? {
              roomId: matchingStepWal.roomId,
              roomSeq: matchingStepWal.roomSeq,
              sentChunks: 0,
              cardSent: true,
              cardPersisted: true,
              sentHtmlAttachments: 0,
              sentDocuments: 0,
            }
          : undefined;
    const suspendPatch: Record<string, unknown> = {
      ...adapterStatePatch,
      pending_question_delivery: null,
      active_card_ref: null,
      ...(settledProgress ? { outbound_progress: settledProgress } : {}),
      ...(transitionForCard ? { pending_card_transition: null } : {}),
    };
    const suspendRoomId =
      settledProgress?.roomId ?? matchingStepWal.roomId ?? cardRoomId;
    const suspendCas = buildRoomCasFields(runner, suspendRoomId);
    const suspendRes = await reportQuestionWalStatus(
      ctx.teamHub,
      runner.bindingId,
      {
        ...suspendCas.fields,
        ...buildQuestionWalCasFields(matchingStepWal),
        clear_pending_card: true,
        clear_pending_card_decision_id: card.decisionId,
        adapter_state_patch: suspendPatch,
      },
    );
    if (!suspendRes.ok) {
      if (suspendRes.reason === "conflict") {
        return {
          handled: false,
          patchPersisted: false,
          outcomeKind: "stale",
        };
      }
      throw new Error(
        "Could not persist uncertain question delivery suspension",
      );
    }
    recordRoomCasSuccess(runner, suspendRoomId, suspendCas);
    if (settledProgress) {
      runner.outboundProgress = settledProgress;
    }
    if (transitionForCard) {
      runner.pendingCardTransition = undefined;
    }
    if (runner.pendingQuestionDelivery?.decisionId === card.decisionId) {
      runner.pendingQuestionDelivery = undefined;
    }
    if (runner.pendingCard?.decisionId === card.decisionId) {
      runner.pendingCard = undefined;
      runner.adapter.syncPendingCard?.(undefined);
    }
    ctx.rememberHandledCard(externalId);
    await ctx.sendNotice("Please open Linger to complete this prompt.");
    return { handled: true, patchPersisted: true, outcomeKind: "invalid" };
  }

  if (
    matchingStepWal &&
    matchingStepWal.sourceExternalId !== externalId &&
    matchingStepWal.phase === "sent_question" &&
    matchingStepWal.cardSent &&
    matchingStepWal.nextState !== undefined
  ) {
    // Q2 was already physically delivered for an earlier selection event;
    // commit that authoritative Q2 state without resending Q2 and reject
    // this newer Q1 event as stale instead of overwriting or duplicating Q2.
    const priorRoomId = matchingStepWal.roomId ?? cardRoomId;
    const priorWalTarget: QuestionDeliveryWalTarget =
      matchingStepWal.roomSeq !== undefined
        ? {
            roomId: priorRoomId,
            roomSeq: matchingStepWal.roomSeq,
            decisionId: card.decisionId,
          }
        : resolveQuestionDeliveryTargetForRunner(runner, card.decisionId, card);
    const priorNextState: PendingQuestionCardState = {
      ...matchingStepWal.nextState,
      ...(matchingStepWal.sentAtMs !== undefined
        ? { promptedAtMs: matchingStepWal.sentAtMs }
        : {}),
    };
    if (!isOwnQuestionWalActive(runner, matchingStepWal)) {
      return { handled: false, patchPersisted: false, outcomeKind: "stale" };
    }
    const priorCommitCas = buildRoomCasFields(runner, priorRoomId);
    const priorRes = await reportQuestionWalStatus(
      ctx.teamHub,
      runner.bindingId,
      {
        ...priorCommitCas.fields,
        ...buildQuestionWalCasFields(matchingStepWal),
        ...(priorCommitCas.switchingRoom
          ? {
              outbound_room_seq: matchingStepWal.roomSeq ?? runner.outboundSeq,
            }
          : {}),
        pending_card: priorNextState as unknown as Record<string, unknown>,
        touch_inbound: true,
        adapter_state_patch: {
          ...matchingStepWal.sendPatch,
          pending_question_delivery: null,
        },
      },
    );
    if (!priorRes.ok) {
      const reconciled = await reconcileQuestionCommitDiscrepancy(
        runner,
        ctx,
        matchingStepWal,
        priorRoomId,
        priorRes,
        effectiveSignal,
      );
      if (reconciled === "committed") {
        return {
          handled: false,
          patchPersisted: true,
          outcomeKind: "stale",
        };
      }
      if (reconciled === "noop" || reconciled === "closed") {
        return {
          handled: false,
          patchPersisted: false,
          outcomeKind: "stale",
        };
      }
      throw new Error(
        "Could not commit already-sent next question step before handling newer click",
      );
    }
    recordRoomCasSuccess(runner, priorRoomId, priorCommitCas);
    if (
      isOwnQuestionWalActive(runner, matchingStepWal) &&
      canMutateOwnQuestionWal(runner, priorWalTarget)
    ) {
      runner.pendingQuestionDelivery = undefined;
    }
    if (
      runner.pendingCard?.decisionId === card.decisionId &&
      runner.pendingCard.version === card.version &&
      runner.pendingCard.kind === "question" &&
      runner.pendingCard.currentIndex === card.currentIndex
    ) {
      runner.pendingCard = priorNextState;
      runner.adapter.syncPendingCard?.(priorNextState);
    }
    ctx.rememberHandledCard(matchingStepWal.sourceExternalId);
    return { handled: false, patchPersisted: true, outcomeKind: "stale" };
  }

  if (
    matchingStepWal &&
    matchingStepWal.sourceExternalId !== externalId &&
    matchingStepWal.phase === "dispatching_question" &&
    (!matchingStepWal.confirmedNotSent ||
      matchingStepWal.sentChunks > 0 ||
      matchingStepWal.cardSent)
  ) {
    ctx.logger.log("warn", "channels.next_question_wal_bound_to_other_event", {
      binding_id: runner.bindingId,
      decision_id: card.decisionId,
      step_index: step.nextState.currentIndex,
      wal_source_external_id: matchingStepWal.sourceExternalId,
      incoming_external_id: externalId,
      sent_chunks: matchingStepWal.sentChunks,
    });
    return { handled: true, patchPersisted: false, outcomeKind: "error" };
  }

  const existingDelivery =
    matchingStepWal &&
    (matchingStepWal.sourceExternalId === externalId ||
      (matchingStepWal.phase === "sent_question" &&
        matchingStepWal.cardSent &&
        matchingStepWal.nextState === undefined))
      ? matchingStepWal
      : undefined;

  const priorHandled =
    card.handledExternalIds ??
    (card.lastExternalId ? [card.lastExternalId] : []);
  const handledExternalIds = priorHandled.includes(externalId)
    ? priorHandled
    : [...priorHandled, externalId];
  const computedNextState: PendingQuestionCardState = {
    ...step.nextState,
    lastExternalId: externalId,
    handledExternalIds,
  };

  let qProgress: PendingQuestionDeliveryProgress;
  if (existingDelivery) {
    const { confirmedNotSent: _existingConfirmedNotSent, ...cleanExisting } =
      existingDelivery;
    // Keep clean checkpoints (`inFlightChunk === undefined`, `resumePending === true`)
    // intact until ALL preflight checks (including the final authorization GET)
    // pass right before issuing the physical POST.
    qProgress = cleanExisting;
  } else {
    const preservedSentChunks = 0;
    const matchingProgress = resolveMatchingOutboundProgressForCard(
      runner,
      card,
    );
    const transitionForCard =
      runner.pendingCardTransition &&
      runner.pendingCardTransition.decisionId === card.decisionId &&
      runner.pendingCardTransition.version === card.version
        ? runner.pendingCardTransition
        : undefined;
    const walTarget = resolveQuestionDeliveryTargetForRunner(
      runner,
      card.decisionId,
      card,
    );
    const walRoomId =
      transitionForCard?.roomId ?? matchingProgress?.roomId ?? walTarget.roomId;
    const walRoomSeq =
      transitionForCard?.roomSeq ??
      matchingProgress?.roomSeq ??
      (cardOrigin.roomSeq !== undefined &&
      (!cardOrigin.roomId || !walRoomId || cardOrigin.roomId === walRoomId)
        ? cardOrigin.roomSeq
        : walRoomId && walRoomId === runner.roomId && runner.outboundSeq > 0
          ? runner.outboundSeq
          : undefined);
    if (
      isPendingCardSuperseded(runner, card) ||
      isQuestionWalBlocked(runner, walTarget)
    ) {
      ctx.logger.log("warn", "channels.next_question_wal_write_blocked", {
        binding_id: runner.bindingId,
        decision_id: card.decisionId,
        wal_decision_id: runner.pendingQuestionDelivery?.decisionId,
        ...(runner.pendingQuestionDelivery?.roomSeq !== undefined
          ? { wal_room_seq: runner.pendingQuestionDelivery.roomSeq }
          : {}),
      });
      return expectedTarget
        ? { handled: false, patchPersisted: false, outcomeKind: "stale" }
        : { handled: false, patchPersisted: false };
    }
    const walNextState = attachPendingCardOriginMeta(computedNextState, {
      ...(walRoomId ? { roomId: walRoomId } : {}),
      ...(walRoomSeq !== undefined ? { roomSeq: walRoomSeq } : {}),
    }) as PendingQuestionCardState;
    const dispatchingProgress: PendingQuestionDeliveryProgress = {
      phase: "dispatching_question",
      decisionId: card.decisionId,
      version: card.version,
      stepIndex: step.nextState.currentIndex,
      questionIndex: step.nextState.currentIndex,
      sourceExternalId: externalId,
      sentChunks: preservedSentChunks,
      cardSent: false,
      resumePending: true,
      nextState: walNextState,
      nextPrompt: step.nextPrompt,
      ...(walRoomId ? { roomId: walRoomId } : {}),
      ...(walRoomSeq !== undefined ? { roomSeq: walRoomSeq } : {}),
      ...(card.messageId ? { messageId: card.messageId } : {}),
    };
    const q1RefPatch = resolveCurrentCardRefPatch(runner, card);
    const preQ2OutboundProgress: OutboundEventProgress | undefined =
      matchingProgress && !matchingProgress.cardPersisted
        ? {
            ...matchingProgress,
            cardSent: true,
            ...(card.promptedAtMs !== undefined
              ? { cardPromptedAtMs: card.promptedAtMs }
              : {}),
          }
        : transitionForCard
          ? {
              roomId: transitionForCard.roomId,
              roomSeq: transitionForCard.roomSeq,
              sentChunks: 0,
              cardSent: true,
              cardPersisted: false,
              ...(card.promptedAtMs !== undefined
                ? { cardPromptedAtMs: card.promptedAtMs }
                : {}),
              sentHtmlAttachments: 0,
              sentDocuments: 0,
            }
          : undefined;
    const cardArmedSuffix = `:${card.decisionId}:${String(card.version)}`;
    const needsQ1Persistence = Boolean(
      preQ2OutboundProgress ||
      transitionForCard ||
      (runner.armedCardProgressKey &&
        runner.armedCardProgressKey.endsWith(cardArmedSuffix)),
    );
    // Atomic pre-Q2 durability barrier: whenever Q1 has not yet been durably
    // persisted, atomically confirm any cross-room switch via expected room/epoch
    // CAS and persist Q1 pending_card, Q1 active_card_ref, cardSent=true
    // outbound progress, and the dispatching_question WAL marker BEFORE
    // physically sending Q2.
    const walCas = buildRoomCasFields(runner, walRoomId);
    const walSaved = await ctx.teamHub.reportStatus(runner.bindingId, {
      ...walCas.fields,
      ...(walCas.switchingRoom
        ? { outbound_room_seq: walRoomSeq ?? runner.outboundSeq }
        : {}),
      ...(needsQ1Persistence || walCas.switchingRoom
        ? { pending_card: card as unknown as Record<string, unknown> }
        : {}),
      adapter_state_patch: {
        ...((needsQ1Persistence || walCas.switchingRoom) && q1RefPatch
          ? q1RefPatch
          : {}),
        ...(preQ2OutboundProgress
          ? { outbound_progress: preQ2OutboundProgress }
          : {}),
        pending_question_delivery:
          serializePendingQuestionDeliveryProgress(dispatchingProgress),
      },
    });
    if (!walSaved) {
      ctx.logger.log("warn", "channels.next_question_dispatch_wal_failed", {
        binding_id: runner.bindingId,
        decision_id: card.decisionId,
        step_index: step.nextState.currentIndex,
      });
      throw new Error(
        "Could not persist Q1 state and dispatching_question marker before sending next question",
      );
    }
    recordRoomCasSuccess(runner, walRoomId, walCas);
    if (preQ2OutboundProgress) {
      runner.outboundProgress = preQ2OutboundProgress;
    }
    if (
      (walRoomId && runner.roomId && runner.roomId !== walRoomId) ||
      runner.pendingCard?.decisionId !== card.decisionId ||
      runner.pendingCard.version !== card.version ||
      runner.pendingCard.kind !== "question" ||
      runner.pendingCard.currentIndex !== card.currentIndex ||
      isPendingCardSuperseded(runner, card) ||
      isQuestionWalBlocked(runner, walTarget)
    ) {
      if (
        (!walRoomId || !runner.roomId || runner.roomId === walRoomId) &&
        canMutateOwnQuestionWal(runner, walTarget, true)
      ) {
        await ctx.teamHub.reportStatus(runner.bindingId, {
          ...buildRoomCasFields(runner, walRoomId).fields,
          ...buildQuestionWalCasFields(dispatchingProgress),
          adapter_state_patch: { pending_question_delivery: null },
        });
      }
      return expectedTarget
        ? { handled: false, patchPersisted: false, outcomeKind: "stale" }
        : { handled: false, patchPersisted: false };
    }
    qProgress = dispatchingProgress;
    runner.pendingQuestionDelivery = qProgress;
  }

  const questionRoomId = qProgress.roomId ?? cardRoomId;
  const baseWalTarget = resolveQuestionDeliveryTargetForRunner(
    runner,
    card.decisionId,
    card,
  );
  const questionWalTarget: QuestionDeliveryWalTarget =
    qProgress.roomSeq !== undefined
      ? {
          roomId: questionRoomId,
          roomSeq: qProgress.roomSeq,
          decisionId: card.decisionId,
        }
      : {
          ...baseWalTarget,
          roomId: questionRoomId,
        };

  let sendPatch: Record<string, unknown> | undefined = qProgress.sendPatch
    ? { ...qProgress.sendPatch }
    : undefined;
  const mergeSendPatch = (patch: Record<string, unknown> | undefined): void => {
    if (patch) sendPatch = { ...sendPatch, ...patch };
  };

  const terminatePermanentlyRejectedQuestion = async (
    outcome: Extract<
      Awaited<ReturnType<typeof sendTextWithRetry>>,
      { readonly ok: false }
    >,
  ): Promise<PendingCardReplyResult> => {
    ctx.logger.log("warn", "channels.next_question_permanently_rejected", {
      binding_id: runner.bindingId,
      decision_id: card.decisionId,
      step_index: step.nextState.currentIndex,
      error_code: outcome.errorCode,
    });
    const canClearWal =
      isOwnQuestionWalActive(runner, qProgress) &&
      canMutateOwnQuestionWal(runner, questionWalTarget);
    if (!canClearWal) {
      return { handled: false, patchPersisted: false, outcomeKind: "stale" };
    }
    const clearPatch = {
      ...adapterStatePatch,
      ...sendPatch,
      active_card_ref: null,
      pending_question_delivery: null,
    };
    const termCas = buildRoomCasFields(runner, questionRoomId);
    recordRunnerSendFailureRateLimitState(runner, outcome);
    const termRes = await reportQuestionWalStatus(
      ctx.teamHub,
      runner.bindingId,
      {
        ...termCas.fields,
        ...buildQuestionWalCasFields(qProgress),
        ...(outcome.runtimeStatus
          ? { runtime_status: outcome.runtimeStatus }
          : {}),
        runtime_error_code: outcome.errorCode,
        clear_pending_card: true,
        clear_pending_card_decision_id: card.decisionId,
        adapter_state_patch: clearPatch,
      },
    );
    if (!termRes.ok && termRes.reason === "conflict") {
      return { handled: false, patchPersisted: false, outcomeKind: "stale" };
    }
    if (termRes.ok) {
      recordRoomCasSuccess(runner, questionRoomId, termCas);
    }
    if (isOwnQuestionWalActive(runner, qProgress)) {
      runner.pendingQuestionDelivery = undefined;
    }
    if (runner.pendingCard?.decisionId === card.decisionId) {
      runner.pendingCard = undefined;
      runner.adapter.syncPendingCard?.(undefined);
    }
    ctx.rememberHandledCard(externalId);
    if (
      outcome.errorCode !== "TELEGRAM_BOT_BLOCKED" &&
      outcome.errorCode !== "DISCORD_DM_BLOCKED"
    ) {
      await ctx.sendNotice("Please open Linger to complete this prompt.");
    }
    return {
      handled: true,
      patchPersisted: termRes.ok,
      outcomeKind: "invalid",
    };
  };

  const handlePartialQuestionDeliveryFailure = async (
    outcome: Extract<
      Awaited<ReturnType<typeof sendTextWithRetry>>,
      { readonly ok: false }
    >,
  ): Promise<PendingCardReplyResult> => {
    const ownsWal =
      isOwnQuestionWalActive(runner, qProgress) &&
      canMutateOwnQuestionWal(runner, questionWalTarget);
    if (!ownsWal) {
      return { handled: false, patchPersisted: false, outcomeKind: "stale" };
    }
    const partialCas = buildRoomCasFields(runner, questionRoomId);
    if (isAmbiguousDeliveryOutcome(outcome)) {
      recordRunnerSendFailureRateLimitState(runner, {
        ...outcome,
        runtimeStatus: outcome.runtimeStatus ?? "error",
      });
      const ambiguousWal: PendingQuestionDeliveryProgress = {
        ...qProgress,
        ambiguousDelivery: true,
        ambiguousErrorCode: outcome.errorCode,
        ...(sendPatch ? { sendPatch } : {}),
      };
      const partialRes = await reportQuestionWalStatus(
        ctx.teamHub,
        runner.bindingId,
        {
          ...partialCas.fields,
          ...buildQuestionWalCasFields(qProgress),
          runtime_status: outcome.runtimeStatus ?? "error",
          runtime_error_code: outcome.errorCode,
          adapter_state_patch: {
            pending_question_delivery:
              serializePendingQuestionDeliveryProgress(ambiguousWal),
          },
        },
      );
      if (!partialRes.ok && partialRes.reason === "conflict") {
        return {
          handled: false,
          patchPersisted: false,
          outcomeKind: "stale",
        };
      }
      if (partialRes.ok) {
        recordRoomCasSuccess(runner, questionRoomId, partialCas);
      }
      if (isOwnQuestionWalActive(runner, qProgress)) {
        runner.pendingQuestionDelivery = ambiguousWal;
      }
      ctx.logger.log(
        "warn",
        "channels.next_question_ambiguous_delivery_paused",
        {
          binding_id: runner.bindingId,
          decision_id: card.decisionId,
          step_index: step.nextState.currentIndex,
          source_external_id: qProgress.sourceExternalId,
          error_code: outcome.errorCode,
        },
      );
      return {
        handled: true,
        patchPersisted: partialRes.ok,
        outcomeKind: "error",
      };
    }
    const canonicalCooldown = recordRunnerSendFailureRateLimitState(
      runner,
      outcome,
    );
    const confirmedNotSent = isConfirmedNotSentOutcome(outcome);
    const confirmedNotSentZeroProgress =
      qProgress.sentChunks === 0 && !qProgress.cardSent && confirmedNotSent;
    const confirmedNotSentPartialProgress =
      qProgress.sentChunks > 0 &&
      !qProgress.cardSent &&
      confirmedNotSent &&
      qProgress.nextState !== undefined &&
      qProgress.nextPrompt !== undefined;
    const { inFlightChunk: _clearedInFlight, ...cleanBase } = qProgress;
    const persistedPartialWal: PendingQuestionDeliveryProgress =
      confirmedNotSentPartialProgress
        ? {
            ...cleanBase,
            resumePending: true,
            ...(sendPatch ? { sendPatch } : {}),
          }
        : {
            ...qProgress,
            ...(sendPatch ? { sendPatch } : {}),
          };
    const partialPatch = {
      pending_question_delivery: confirmedNotSentZeroProgress
        ? null
        : serializePendingQuestionDeliveryProgress(persistedPartialWal),
    };
    const partialRes = await reportQuestionWalStatus(
      ctx.teamHub,
      runner.bindingId,
      {
        ...partialCas.fields,
        ...buildQuestionWalCasFields(qProgress),
        ...(outcome.runtimeStatus
          ? { runtime_status: outcome.runtimeStatus }
          : {}),
        ...(outcome.runtimeStatus
          ? { runtime_error_code: outcome.errorCode }
          : {}),
        ...(canonicalCooldown ? { cooldown_until: canonicalCooldown } : {}),
        adapter_state_patch: partialPatch,
      },
    );
    if (!partialRes.ok && partialRes.reason === "conflict") {
      return { handled: false, patchPersisted: false, outcomeKind: "stale" };
    }
    if (partialRes.ok) {
      recordRoomCasSuccess(runner, questionRoomId, partialCas);
      if (
        confirmedNotSentZeroProgress &&
        isOwnQuestionWalActive(runner, qProgress)
      ) {
        runner.pendingQuestionDelivery = undefined;
      } else if (
        confirmedNotSentPartialProgress &&
        isOwnQuestionWalActive(runner, qProgress)
      ) {
        runner.pendingQuestionDelivery = persistedPartialWal;
      }
    } else if (
      confirmedNotSentZeroProgress &&
      isOwnQuestionWalActive(runner, qProgress)
    ) {
      runner.pendingQuestionDelivery = {
        ...qProgress,
        confirmedNotSent: true,
      };
      ctx.scheduleRetry?.(500);
    } else if (
      confirmedNotSentPartialProgress &&
      isOwnQuestionWalActive(runner, qProgress)
    ) {
      runner.pendingQuestionDelivery = persistedPartialWal;
    }
    if (confirmedNotSentPartialProgress) {
      ctx.scheduleRetry?.(
        outcome.cooldownSec && outcome.cooldownSec > 0
          ? outcome.cooldownSec * 1000
          : 1_000,
      );
    }
    throw new Error(
      `Failed to deliver next question prompt (${outcome.errorCode})`,
    );
  };

  const persistSentQuestionReceipt = async (): Promise<
    "ok" | "conflict" | "error"
  > => {
    if (
      !isOwnQuestionWalActive(runner, qProgress) ||
      !canMutateOwnQuestionWal(runner, questionWalTarget)
    ) {
      return "conflict";
    }
    // Immediately upgrade pending_question_delivery to `sent_question`
    // (without overwriting active_card_ref yet) under atomic WAL-identity CAS
    // so a crash/restart before the final pending_card commit recovers
    // idempotently without resending Q2 and without clobbering a newer card B.
    const receiptCas = buildRoomCasFields(runner, questionRoomId);
    const receiptRes = await reportQuestionWalStatus(
      ctx.teamHub,
      runner.bindingId,
      {
        ...receiptCas.fields,
        ...buildQuestionWalCasFields(qProgress),
        adapter_state_patch: {
          pending_question_delivery:
            serializePendingQuestionDeliveryProgress(qProgress),
        },
      },
    );
    if (receiptRes.ok) {
      recordRoomCasSuccess(runner, questionRoomId, receiptCas);
      if (isOwnQuestionWalActive(runner, qProgress)) {
        runner.pendingQuestionDelivery = qProgress;
      }
      return "ok";
    }
    if (receiptRes.reason === "conflict") {
      return "conflict";
    }
    ctx.logger.log("warn", "channels.next_question_receipt_persist_failed", {
      binding_id: runner.bindingId,
      decision_id: card.decisionId,
      step_index: step.nextState.currentIndex,
    });
    return "error";
  };

  const handleAbortedQuestionSend = async (
    outcome: Extract<
      Awaited<ReturnType<typeof sendTextWithRetry>>,
      { readonly ok: false }
    >,
  ): Promise<never> => {
    if (isConfirmedNotSentOutcome(outcome)) {
      if (qProgress.sentChunks === 0 && !qProgress.cardSent) {
        await clearZeroSendDispatchingQuestionWal(
          runner,
          ctx,
          qProgress,
          questionWalTarget,
          questionRoomId,
        );
      } else if (qProgress.sentChunks > 0 && !qProgress.cardSent) {
        await markResumableQuestionWalOnAbort(
          runner,
          ctx,
          qProgress,
          questionWalTarget,
          questionRoomId,
          sendPatch,
        );
      }
    }
    throw new Error(
      "Channel binding is no longer authorized to send next question",
    );
  };

  let sentNextQuestionThisCall = false;
  const rateLimitSnapshot = captureOutboundRateLimitSnapshot(runner);
  if (!qProgress.cardSent) {
    if (runner.adapter.sendCard) {
      const allPromptChunks = runner.adapter.splitPlainText
        ? runner.adapter.splitPlainText(step.nextPrompt)
        : runner.adapter.splitText
          ? runner.adapter.splitText(step.nextPrompt)
          : channelText(
              step.nextPrompt,
              runner.adapter.capabilities.maxTextChars,
            );
      const leadingChunks =
        allPromptChunks.length > 1 ? allPromptChunks.slice(0, -1) : [];
      const finalCardText =
        allPromptChunks[allPromptChunks.length - 1] ?? step.nextPrompt;

      for (let i = qProgress.sentChunks; i < leadingChunks.length; i += 1) {
        const armer = createQuestionChunkArmer(
          runner,
          ctx,
          qProgress,
          i,
          questionWalTarget,
          questionRoomId,
          effectiveSignal,
        );
        const outcome = await sendTextWithRetry(
          runner,
          leadingChunks[i]!,
          runner.outboundSeq,
          undefined,
          sendAuth,
          armer.beforePhysicalSend,
          armer.disarmBeforeRetryWait,
          ["question", card.decisionId, card.currentIndex, i].join(":"),
        );
        const armResult = armer.getResult();
        if (armResult?.status === "conflict") {
          return {
            handled: false,
            patchPersisted: false,
            outcomeKind: "stale",
          };
        }
        if (armResult?.status === "deferred") {
          throw new Error(
            "Could not persist next question chunk in-flight barrier",
          );
        }
        if (armResult?.status === "ok") {
          qProgress = armResult.wal;
        }
        if (!outcome.ok) {
          if (isAbortedSendOutcome(outcome)) {
            await handleAbortedQuestionSend(outcome);
          }
          if (isPermanentSendRejection(outcome)) {
            return terminatePermanentlyRejectedQuestion(outcome);
          }
          return handlePartialQuestionDeliveryFailure(outcome);
        }
        mergeSendPatch(outcome.adapterStatePatch);
        qProgress = {
          ...qProgress,
          sentChunks: i + 1,
          ...(sendPatch ? { sendPatch } : {}),
        };
        const checkpoint = await persistQuestionChunkProgress(
          runner,
          ctx,
          qProgress,
          questionWalTarget,
          questionRoomId,
          effectiveSignal,
        );
        if (checkpoint.status === "conflict") {
          return {
            handled: false,
            patchPersisted: false,
            outcomeKind: "stale",
          };
        }
        if (checkpoint.status === "deferred") {
          throw new Error("Could not persist next question chunk progress");
        }
        qProgress = checkpoint.wal;
      }

      const cardArmer = createQuestionChunkArmer(
        runner,
        ctx,
        qProgress,
        leadingChunks.length,
        questionWalTarget,
        questionRoomId,
        effectiveSignal,
      );
      const outcome = await sendCardWithRetry(
        runner,
        {
          text: finalCardText,
          state: step.nextState,
          roomSeq: runner.outboundSeq,
          deferActivation: true,
          ...(effectiveSignal ? { signal: effectiveSignal } : {}),
        },
        sendAuth,
        cardArmer.beforePhysicalSend,
        cardArmer.disarmBeforeRetryWait,
      );
      const cardArmResult = cardArmer.getResult();
      if (cardArmResult?.status === "conflict") {
        return {
          handled: false,
          patchPersisted: false,
          outcomeKind: "stale",
        };
      }
      if (cardArmResult?.status === "deferred") {
        throw new Error(
          "Could not persist next question chunk in-flight barrier",
        );
      }
      if (cardArmResult?.status === "ok") {
        qProgress = cardArmResult.wal;
      }
      if (!outcome.ok) {
        if (isAbortedSendOutcome(outcome)) {
          await handleAbortedQuestionSend(outcome);
        }
        if (isPermanentSendRejection(outcome)) {
          return terminatePermanentlyRejectedQuestion(outcome);
        }
        return handlePartialQuestionDeliveryFailure(outcome);
      }
      sentNextQuestionThisCall = true;
      mergeSendPatch(outcome.adapterStatePatch);
      const sentCardNextState: PendingQuestionCardState = {
        ...(qProgress.nextState ?? computedNextState),
        ...(outcome.sentAtMs !== undefined
          ? { promptedAtMs: outcome.sentAtMs }
          : {}),
      };
      const {
        inFlightChunk: _clearedCardInFlight,
        resumePending: _clearedCardResume,
        ...sentCardBase
      } = qProgress;
      qProgress = {
        ...sentCardBase,
        phase: "sent_question",
        cardSent: true,
        nextState: sentCardNextState,
        ...(outcome.sentMessageId !== undefined
          ? { sentMessageId: outcome.sentMessageId }
          : {}),
        ...(sendPatch ? { sendPatch } : {}),
        ...(outcome.sentAtMs !== undefined
          ? { sentAtMs: outcome.sentAtMs }
          : {}),
      };
      // Immediately record delivered `sent_question` state in memory BEFORE
      // persisting receipt/commit so dual TeamHub transient failures never cause
      // Discord or Telegram same-source retries to re-POST Q2.
      if (
        isOwnQuestionWalActive(runner, qProgress) &&
        canMutateOwnQuestionWal(runner, questionWalTarget)
      ) {
        runner.pendingQuestionDelivery = qProgress;
      }
      if (isOwnQuestionWalActive(runner, qProgress)) {
        const receiptOutcome = await persistSentQuestionReceipt();
        if (receiptOutcome === "conflict") {
          const reconciled = await reconcileQuestionCommitDiscrepancy(
            runner,
            ctx,
            qProgress,
            questionRoomId,
            { ok: false, reason: "conflict", status: 409 },
            effectiveSignal,
          );
          if (reconciled === "committed") {
            return {
              handled: true,
              patchPersisted: true,
              outcomeKind: "next_question",
            };
          }
          if (reconciled === "noop" || reconciled === "closed") {
            return {
              handled: false,
              patchPersisted: false,
              outcomeKind: "stale",
            };
          }
          throw new Error("Could not reconcile pending question receipt state");
        }
      }
    } else {
      const promptChunks = channelText(
        step.nextPrompt,
        runner.adapter.capabilities.maxTextChars,
      );
      let lastSentMessageId: string | number | undefined;
      let lastSentAtMs: number | undefined;
      for (let i = qProgress.sentChunks; i < promptChunks.length; i += 1) {
        const armer = createQuestionChunkArmer(
          runner,
          ctx,
          qProgress,
          i,
          questionWalTarget,
          questionRoomId,
          effectiveSignal,
        );
        const outcome = await sendTextWithRetry(
          runner,
          promptChunks[i]!,
          runner.outboundSeq,
          undefined,
          sendAuth,
          armer.beforePhysicalSend,
          armer.disarmBeforeRetryWait,
          ["question", card.decisionId, card.currentIndex, i].join(":"),
        );
        const armResult = armer.getResult();
        if (armResult?.status === "conflict") {
          return {
            handled: false,
            patchPersisted: false,
            outcomeKind: "stale",
          };
        }
        if (armResult?.status === "deferred") {
          throw new Error(
            "Could not persist next question chunk in-flight barrier",
          );
        }
        if (armResult?.status === "ok") {
          qProgress = armResult.wal;
        }
        if (!outcome.ok) {
          if (isAbortedSendOutcome(outcome)) {
            await handleAbortedQuestionSend(outcome);
          }
          if (isPermanentSendRejection(outcome)) {
            return terminatePermanentlyRejectedQuestion(outcome);
          }
          return handlePartialQuestionDeliveryFailure(outcome);
        }
        mergeSendPatch(outcome.adapterStatePatch);
        if (outcome.sentMessageId !== undefined) {
          lastSentMessageId = outcome.sentMessageId;
        }
        if (outcome.sentAtMs !== undefined) {
          lastSentAtMs = outcome.sentAtMs;
        }
        qProgress = {
          ...qProgress,
          sentChunks: i + 1,
          ...(sendPatch ? { sendPatch } : {}),
        };
        if (i < promptChunks.length - 1) {
          const checkpoint = await persistQuestionChunkProgress(
            runner,
            ctx,
            qProgress,
            questionWalTarget,
            questionRoomId,
            effectiveSignal,
          );
          if (checkpoint.status === "conflict") {
            return {
              handled: false,
              patchPersisted: false,
              outcomeKind: "stale",
            };
          }
          if (checkpoint.status === "deferred") {
            throw new Error("Could not persist next question chunk progress");
          }
          qProgress = checkpoint.wal;
        } else if (isOwnQuestionWalActive(runner, qProgress)) {
          runner.pendingQuestionDelivery = qProgress;
        }
      }
      sentNextQuestionThisCall = true;
      const sentTextNextState: PendingQuestionCardState = {
        ...(qProgress.nextState ?? computedNextState),
        ...(lastSentAtMs !== undefined ? { promptedAtMs: lastSentAtMs } : {}),
      };
      const {
        inFlightChunk: _clearedTextInFlight,
        resumePending: _clearedTextResume,
        ...sentTextBase
      } = qProgress;
      qProgress = {
        ...sentTextBase,
        phase: "sent_question",
        cardSent: true,
        nextState: sentTextNextState,
        ...(lastSentMessageId !== undefined
          ? { sentMessageId: lastSentMessageId }
          : {}),
        ...(sendPatch ? { sendPatch } : {}),
        ...(lastSentAtMs !== undefined ? { sentAtMs: lastSentAtMs } : {}),
      };
      if (
        isOwnQuestionWalActive(runner, qProgress) &&
        canMutateOwnQuestionWal(runner, questionWalTarget)
      ) {
        runner.pendingQuestionDelivery = qProgress;
      }
      if (isOwnQuestionWalActive(runner, qProgress)) {
        const receiptOutcome = await persistSentQuestionReceipt();
        if (receiptOutcome === "conflict") {
          const reconciled = await reconcileQuestionCommitDiscrepancy(
            runner,
            ctx,
            qProgress,
            questionRoomId,
            { ok: false, reason: "conflict", status: 409 },
            effectiveSignal,
          );
          if (reconciled === "committed") {
            return {
              handled: true,
              patchPersisted: true,
              outcomeKind: "next_question",
            };
          }
          if (reconciled === "noop" || reconciled === "closed") {
            return {
              handled: false,
              patchPersisted: false,
              outcomeKind: "stale",
            };
          }
          throw new Error("Could not reconcile pending question receipt state");
        }
      }
    }
  }

  if (
    (questionRoomId && runner.roomId && runner.roomId !== questionRoomId) ||
    runner.pendingCard?.decisionId !== card.decisionId ||
    runner.pendingCard.version !== card.version ||
    runner.pendingCard.kind !== "question" ||
    runner.pendingCard.currentIndex !== card.currentIndex ||
    isPendingCardSuperseded(runner, card) ||
    isQuestionWalBlocked(runner, questionWalTarget) ||
    !isOwnQuestionWalActive(runner, qProgress)
  ) {
    if (
      (!questionRoomId || !runner.roomId || runner.roomId === questionRoomId) &&
      isOwnQuestionWalActive(runner, qProgress) &&
      canMutateOwnQuestionWal(runner, questionWalTarget)
    ) {
      await reportQuestionWalStatus(ctx.teamHub, runner.bindingId, {
        ...buildRoomCasFields(runner, questionRoomId).fields,
        ...buildQuestionWalCasFields(qProgress),
        adapter_state_patch: { pending_question_delivery: null },
      });
    }
    if (
      isOwnQuestionWalActive(runner, qProgress) &&
      canMutateOwnQuestionWal(runner, questionWalTarget)
    ) {
      runner.pendingQuestionDelivery = undefined;
    }
    ctx.rememberHandledCard(externalId);
    return { handled: true, patchPersisted: false };
  }

  const authoritativeNextBase = qProgress.nextState ?? computedNextState;
  const nextState: PendingQuestionCardState = {
    ...authoritativeNextBase,
    ...(qProgress.sentAtMs !== undefined
      ? { promptedAtMs: qProgress.sentAtMs }
      : {}),
  };
  const mergedPatch = {
    ...adapterStatePatch,
    ...sendPatch,
    pending_question_delivery: null,
  };
  const commitCas = buildRoomCasFields(runner, questionRoomId);
  const rateLimitClear = resolveConditionalRateLimitClearFields(
    runner,
    runner.roomId ? questionRoomId : undefined,
    sentNextQuestionThisCall,
    rateLimitSnapshot,
  );
  const commitRes = await reportQuestionWalStatus(
    ctx.teamHub,
    runner.bindingId,
    {
      ...commitCas.fields,
      ...buildQuestionWalCasFields(qProgress),
      ...rateLimitClear.fields,
      ...(commitCas.switchingRoom
        ? { outbound_room_seq: qProgress.roomSeq ?? runner.outboundSeq }
        : {}),
      pending_card: nextState as unknown as Record<string, unknown>,
      touch_inbound: true,
      adapter_state_patch: mergedPatch,
    },
  );
  if (!commitRes.ok) {
    const reconciled = await reconcileQuestionCommitDiscrepancy(
      runner,
      ctx,
      qProgress,
      questionRoomId,
      commitRes,
      effectiveSignal,
    );
    if (reconciled === "committed") {
      return {
        handled: true,
        patchPersisted: true,
        outcomeKind: "next_question",
      };
    }
    if (reconciled === "noop" || reconciled === "closed") {
      return { handled: false, patchPersisted: false, outcomeKind: "stale" };
    }
    // Keep qProgress.cardSent = true so retrying the same update persists
    // state without duplicating the next question prompt or diverging steps.
    throw new Error("Could not persist pending question card progress");
  }
  recordRoomCasSuccess(runner, questionRoomId, commitCas);
  await commitConditionalRateLimitClear(
    runner,
    ctx.teamHub,
    rateLimitClear,
    commitCas.fields,
    commitRes.runtimeCleared,
  );
  if (isOwnQuestionWalActive(runner, qProgress)) {
    runner.pendingQuestionDelivery = undefined;
  }
  if (
    runner.pendingCard?.decisionId === card.decisionId &&
    runner.pendingCard.version === card.version &&
    runner.pendingCard.kind === "question" &&
    runner.pendingCard.currentIndex === card.currentIndex
  ) {
    runner.pendingCard = nextState;
    runner.adapter.syncPendingCard?.(nextState);
  } else if (runner.pendingCard === undefined) {
    const clearCasFields = buildPinnedSameRoomCardClearCasFields(
      questionRoomId,
      runner.persistedOutboundRoomId,
      runner.outboundRoomEpoch,
    );
    if (clearCasFields) {
      await ctx.teamHub.reportStatus(runner.bindingId, {
        ...clearCasFields,
        clear_pending_card: true,
        clear_pending_card_decision_id: card.decisionId,
      });
    }
  }
  ctx.rememberHandledCard(externalId);
  return {
    handled: true,
    patchPersisted: true,
    outcomeKind: "next_question",
  };
}
