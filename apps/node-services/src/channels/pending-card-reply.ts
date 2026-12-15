import {
  advancePendingCard,
  channelText,
  parseNumberedAnswer,
  type PendingCardState,
  type PendingQuestionCardState,
} from "@linger/service-kit/channel-bridge";

import type { CardActionOutcome } from "./adapter.js";
import {
  isAbortedSendOutcome,
  isPermanentSendRejection,
  sendCardWithRetry,
  sendTextWithRetry,
  verifyRunnerAuthorized,
  type OutboundEventProgress,
  type OutboundRunnerState,
  type OutboundSendAuth,
} from "./outbound-delivery.js";
import {
  attachPendingCardOriginMeta,
  matchesPendingCardTarget,
  readPendingCardOriginMeta,
  serializePendingQuestionDeliveryProgress,
  type ExpectedPendingCardTarget,
  type PendingQuestionDeliveryProgress,
  type QuestionDeliveryWalTarget,
} from "./pending-card-codec.js";
import {
  captureOutboundRateLimitSnapshot,
  commitConditionalRateLimitClear,
  isAmbiguousDeliveryOutcome,
  isConfirmedNotSentOutcome,
  recordRunnerSendFailureRateLimitState,
  resolveConditionalRateLimitClearFields,
} from "./outbound-delivery-helpers.js";
import {
  buildRoomCasFields,
  canMutateOwnQuestionWal,
  clearZeroSendDispatchingQuestionWal,
  isQuestionWalBlocked,
  markResumableQuestionWalOnAbort,
  persistQuestionChunkProgress,
  reconcilePendingQuestionDeliveryCommit,
  recordRoomCasSuccess,
  resolveCurrentCardRefPatch,
  resolveEffectiveSignal,
  resolveMatchingOutboundProgressForCard,
  resumePendingQuestionDelivery,
  type PendingCardReplyContext,
  type PendingCardReplyRunner,
} from "./pending-question-wal.js";
import {
  constantTimeStringEqual,
  readPendingApprovalReactionMeta,
} from "./reaction-approval-lingerx.js";
import {
  findSupersedingQuestionWalForCard,
  isPendingCardSuperseded,
  resolveQuestionDeliveryTargetForRunner,
} from "./supervisor-room-state.js";

export {
  cleanupZeroSendQuestionWal,
  reconcilePendingQuestionDeliveryCommit,
  resumePendingQuestionDelivery,
  type PendingCardReplyContext,
  type PendingCardReplyRunner,
  type QuestionWalRecoveryResult,
} from "./pending-question-wal.js";

export interface PendingCardReplyResult {
  readonly handled: boolean;
  readonly patchPersisted: boolean;
  readonly outcomeKind?: CardActionOutcome;
}

export async function handlePendingCardReply(
  runner: PendingCardReplyRunner,
  ctx: PendingCardReplyContext,
  externalId: string,
  senderExternalId: string,
  trimmedText: string,
  adapterStatePatch: Record<string, unknown> | undefined,
  allowTextDecisionReply: boolean,
  expectedTarget?: ExpectedPendingCardTarget,
  callSignal?: AbortSignal,
): Promise<PendingCardReplyResult> {
  const effectiveSignal = resolveEffectiveSignal(runner.signal, callSignal);
  let card: PendingCardState | undefined = runner.pendingCard;
  if (!card) {
    return expectedTarget
      ? { handled: false, patchPersisted: false, outcomeKind: "stale" }
      : { handled: false, patchPersisted: false };
  }
  const shouldVerifyOwner =
    ctx.enforceOwnerMatch === true || runner.ownerExternalId !== undefined;
  if (shouldVerifyOwner) {
    const ownerId = runner.ownerExternalId?.trim() ?? "";
    const senderId = senderExternalId.trim();
    if (!ownerId || !senderId || !constantTimeStringEqual(ownerId, senderId)) {
      ctx.logger.log("warn", "channels.pending_card_reply_owner_mismatch", {
        binding_id: runner.bindingId,
        provider: runner.adapter.provider,
        external_id: externalId,
      });
      return { handled: true, patchPersisted: false, outcomeKind: "invalid" };
    }
  }
  if (
    card.kind === "question" &&
    runner.pendingQuestionDelivery?.phase === "sent_question" &&
    runner.pendingQuestionDelivery.cardSent &&
    runner.pendingQuestionDelivery.nextState &&
    runner.pendingQuestionDelivery.decisionId === card.decisionId &&
    runner.pendingQuestionDelivery.version === card.version &&
    runner.pendingQuestionDelivery.stepIndex > card.currentIndex
  ) {
    const walSourceExternalId = runner.pendingQuestionDelivery.sourceExternalId;
    const isSameSourceReplay = walSourceExternalId === externalId;
    const walRecovery = await reconcilePendingQuestionDeliveryCommit(
      runner,
      ctx,
      isSameSourceReplay ? adapterStatePatch : undefined,
      effectiveSignal,
    );
    if (walRecovery === "error") {
      throw new Error(
        "Could not commit pending question step before processing reply",
      );
    }
    if (walRecovery === "committed" && isSameSourceReplay) {
      return {
        handled: true,
        patchPersisted: true,
        outcomeKind: "next_question",
      };
    }
    card = runner.pendingCard;
  } else if (
    card.kind === "question" &&
    runner.pendingQuestionDelivery?.phase === "dispatching_question" &&
    !runner.pendingQuestionDelivery.cardSent &&
    !runner.pendingQuestionDelivery.ambiguousDelivery &&
    !runner.pendingQuestionDelivery.uncertainRestart &&
    runner.pendingQuestionDelivery.sentChunks > 0 &&
    runner.pendingQuestionDelivery.resumePending === true &&
    runner.pendingQuestionDelivery.nextState !== undefined &&
    runner.pendingQuestionDelivery.nextPrompt !== undefined &&
    runner.pendingQuestionDelivery.decisionId === card.decisionId &&
    runner.pendingQuestionDelivery.version === card.version &&
    runner.pendingQuestionDelivery.stepIndex > card.currentIndex &&
    runner.pendingQuestionDelivery.sourceExternalId !== externalId
  ) {
    const resumed = await resumePendingQuestionDelivery(
      runner,
      ctx,
      effectiveSignal,
    );
    if (resumed === "error") {
      throw new Error(
        "Could not resume pending question delivery before processing reply",
      );
    }
    if (resumed === "deferred") {
      return { handled: true, patchPersisted: false, outcomeKind: "error" };
    }
    card = runner.pendingCard;
  }
  if (!card) {
    return expectedTarget
      ? { handled: false, patchPersisted: false, outcomeKind: "stale" }
      : { handled: false, patchPersisted: false };
  }
  const cardOrigin = readPendingCardOriginMeta(card);
  const cardRoomId =
    (runner.pendingCardTransition?.decisionId === card.decisionId
      ? runner.pendingCardTransition.roomId
      : undefined) ??
    (runner.pendingQuestionDelivery?.decisionId === card.decisionId
      ? runner.pendingQuestionDelivery.roomId
      : undefined) ??
    cardOrigin.roomId ??
    runner.roomId;
  if (expectedTarget && !matchesPendingCardTarget(card, expectedTarget)) {
    return { handled: false, patchPersisted: false, outcomeKind: "stale" };
  }
  if (
    card.kind === "question" &&
    (card.lastExternalId === externalId ||
      card.handledExternalIds?.includes(externalId))
  ) {
    ctx.rememberHandledCard(externalId);
    return { handled: true, patchPersisted: false };
  }
  const step = advancePendingCard(card, trimmedText, undefined, {
    allowTextDecisionReply,
  });
  if (step.action === "passthrough") {
    return { handled: false, patchPersisted: false };
  }

  const entrySupersedingWal = findSupersedingQuestionWalForCard(
    runner,
    card.decisionId,
    card,
  );
  if (entrySupersedingWal || isPendingCardSuperseded(runner, card)) {
    ctx.logger.log("warn", "channels.pending_card_reply_blocked_by_newer_wal", {
      binding_id: runner.bindingId,
      decision_id: card.decisionId,
      ...(entrySupersedingWal
        ? {
            wal_decision_id: entrySupersedingWal.decisionId,
            ...(entrySupersedingWal.roomSeq !== undefined
              ? { wal_room_seq: entrySupersedingWal.roomSeq }
              : {}),
          }
        : {}),
    });
    return expectedTarget
      ? { handled: false, patchPersisted: false, outcomeKind: "stale" }
      : { handled: false, patchPersisted: false };
  }

  if (step.action === "next_question") {
    if (card.kind !== "question") {
      return { handled: false, patchPersisted: false };
    }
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
        if (runner.pendingCard?.decisionId === card.decisionId) {
          runner.pendingCard = undefined;
        }
        const closeCas = buildRoomCasFields(runner, cardRoomId);
        const closedSaved = await ctx.teamHub.reportStatus(runner.bindingId, {
          ...closeCas.fields,
          clear_pending_card: true,
          clear_pending_card_decision_id: card.decisionId,
        });
        if (closedSaved) {
          recordRoomCasSuccess(runner, cardRoomId, closeCas);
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
      const settledProgress: OutboundEventProgress | undefined =
        matchingProgress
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
            : matchingStepWal.roomId && matchingStepWal.roomSeq !== undefined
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
      const saved = await ctx.teamHub.reportStatus(runner.bindingId, {
        ...suspendCas.fields,
        clear_pending_card: true,
        clear_pending_card_decision_id: card.decisionId,
        adapter_state_patch: suspendPatch,
      });
      if (!saved) {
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
          : resolveQuestionDeliveryTargetForRunner(
              runner,
              card.decisionId,
              card,
            );
      const priorNextState: PendingQuestionCardState = {
        ...matchingStepWal.nextState,
        ...(matchingStepWal.sentAtMs !== undefined
          ? { promptedAtMs: matchingStepWal.sentAtMs }
          : {}),
      };
      const priorClearWal = canMutateOwnQuestionWal(
        runner,
        priorWalTarget,
        true,
      );
      const priorCommitCas = buildRoomCasFields(runner, priorRoomId);
      const priorSaved = await ctx.teamHub.reportStatus(runner.bindingId, {
        ...priorCommitCas.fields,
        ...(priorCommitCas.switchingRoom
          ? { outbound_room_seq: matchingStepWal.roomSeq ?? runner.outboundSeq }
          : {}),
        pending_card: priorNextState as unknown as Record<string, unknown>,
        touch_inbound: true,
        adapter_state_patch: {
          ...matchingStepWal.sendPatch,
          ...(priorClearWal ? { pending_question_delivery: null } : {}),
        },
      });
      if (!priorSaved) {
        throw new Error(
          "Could not commit already-sent next question step before handling newer click",
        );
      }
      recordRoomCasSuccess(runner, priorRoomId, priorCommitCas);
      if (canMutateOwnQuestionWal(runner, priorWalTarget)) {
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
        },
      );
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
      const {
        resumePending: existingResumePending,
        confirmedNotSent: _existingConfirmedNotSent,
        ...cleanExisting
      } = existingDelivery;
      qProgress = cleanExisting;
      if (existingResumePending) {
        const resumeRoomId = qProgress.roomId ?? cardRoomId;
        const preSendCas = buildRoomCasFields(runner, resumeRoomId);
        const preSendSaved = await ctx.teamHub.reportStatus(runner.bindingId, {
          ...preSendCas.fields,
          adapter_state_patch: {
            pending_question_delivery:
              serializePendingQuestionDeliveryProgress(qProgress),
          },
        });
        if (!preSendSaved) {
          throw new Error(
            "Could not clear resumePending barrier before resuming question delivery",
          );
        }
        recordRoomCasSuccess(runner, resumeRoomId, preSendCas);
        runner.pendingQuestionDelivery = qProgress;
      }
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
        transitionForCard?.roomId ??
        matchingProgress?.roomId ??
        walTarget.roomId;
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
    const mergeSendPatch = (
      patch: Record<string, unknown> | undefined,
    ): void => {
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
      const canClearWal = canMutateOwnQuestionWal(runner, questionWalTarget);
      if (canClearWal) {
        runner.pendingQuestionDelivery = undefined;
      }
      if (runner.pendingCard?.decisionId === card.decisionId) {
        runner.pendingCard = undefined;
        runner.adapter.syncPendingCard?.(undefined);
      }
      ctx.rememberHandledCard(externalId);
      const clearPatch = {
        ...adapterStatePatch,
        ...sendPatch,
        active_card_ref: null,
        ...(canClearWal ? { pending_question_delivery: null } : {}),
      };
      const termCas = buildRoomCasFields(runner, questionRoomId);
      recordRunnerSendFailureRateLimitState(runner, outcome);
      const saved = await ctx.teamHub.reportStatus(runner.bindingId, {
        ...termCas.fields,
        ...(outcome.runtimeStatus
          ? { runtime_status: outcome.runtimeStatus }
          : {}),
        runtime_error_code: outcome.errorCode,
        clear_pending_card: true,
        clear_pending_card_decision_id: card.decisionId,
        adapter_state_patch: clearPatch,
      });
      if (saved) {
        recordRoomCasSuccess(runner, questionRoomId, termCas);
      }
      if (
        outcome.errorCode !== "TELEGRAM_BOT_BLOCKED" &&
        outcome.errorCode !== "DISCORD_DM_BLOCKED"
      ) {
        await ctx.sendNotice("Please open Linger to complete this prompt.");
      }
      return { handled: true, patchPersisted: saved, outcomeKind: "invalid" };
    };

    const handlePartialQuestionDeliveryFailure = async (
      outcome: Extract<
        Awaited<ReturnType<typeof sendTextWithRetry>>,
        { readonly ok: false }
      >,
    ): Promise<PendingCardReplyResult> => {
      const canWritePartialWal = canMutateOwnQuestionWal(
        runner,
        questionWalTarget,
        true,
      );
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
        if (canWritePartialWal) {
          runner.pendingQuestionDelivery = ambiguousWal;
        }
        const partialSaved = await ctx.teamHub.reportStatus(runner.bindingId, {
          ...partialCas.fields,
          runtime_status: outcome.runtimeStatus ?? "error",
          runtime_error_code: outcome.errorCode,
          ...(canWritePartialWal
            ? {
                adapter_state_patch: {
                  pending_question_delivery:
                    serializePendingQuestionDeliveryProgress(ambiguousWal),
                },
              }
            : {}),
        });
        if (partialSaved) {
          recordRoomCasSuccess(runner, questionRoomId, partialCas);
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
          patchPersisted: partialSaved,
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
      const persistedPartialWal: PendingQuestionDeliveryProgress = {
        ...qProgress,
        ...(confirmedNotSentPartialProgress ? { resumePending: true } : {}),
        ...(sendPatch ? { sendPatch } : {}),
      };
      const partialPatch = canWritePartialWal
        ? {
            pending_question_delivery: confirmedNotSentZeroProgress
              ? null
              : serializePendingQuestionDeliveryProgress(persistedPartialWal),
          }
        : undefined;
      if (
        confirmedNotSentPartialProgress &&
        canWritePartialWal &&
        runner.pendingQuestionDelivery?.sourceExternalId ===
          qProgress.sourceExternalId
      ) {
        runner.pendingQuestionDelivery = persistedPartialWal;
      }
      const partialSaved = await ctx.teamHub.reportStatus(runner.bindingId, {
        ...partialCas.fields,
        ...(outcome.runtimeStatus
          ? { runtime_status: outcome.runtimeStatus }
          : {}),
        ...(outcome.runtimeStatus
          ? { runtime_error_code: outcome.errorCode }
          : {}),
        ...(canonicalCooldown ? { cooldown_until: canonicalCooldown } : {}),
        ...(partialPatch ? { adapter_state_patch: partialPatch } : {}),
      });
      if (partialSaved) {
        recordRoomCasSuccess(runner, questionRoomId, partialCas);
        if (
          confirmedNotSentZeroProgress &&
          canMutateOwnQuestionWal(runner, questionWalTarget) &&
          runner.pendingQuestionDelivery?.sourceExternalId ===
            qProgress.sourceExternalId
        ) {
          runner.pendingQuestionDelivery = undefined;
        }
      } else if (
        confirmedNotSentZeroProgress &&
        canMutateOwnQuestionWal(runner, questionWalTarget) &&
        runner.pendingQuestionDelivery?.sourceExternalId ===
          qProgress.sourceExternalId
      ) {
        runner.pendingQuestionDelivery = {
          ...qProgress,
          confirmedNotSent: true,
        };
        ctx.scheduleRetry?.(500);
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

    const persistSentQuestionReceipt = async (): Promise<void> => {
      if (!canMutateOwnQuestionWal(runner, questionWalTarget, true)) {
        return;
      }
      // Immediately upgrade pending_question_delivery to `sent_question`
      // (without overwriting active_card_ref yet) so a crash/restart before the
      // final pending_card commit recovers idempotently without resending Q2.
      const receiptCas = buildRoomCasFields(runner, questionRoomId);
      const receiptSaved = await ctx.teamHub.reportStatus(runner.bindingId, {
        ...receiptCas.fields,
        adapter_state_patch: {
          pending_question_delivery:
            serializePendingQuestionDeliveryProgress(qProgress),
        },
      });
      if (receiptSaved) {
        recordRoomCasSuccess(runner, questionRoomId, receiptCas);
      } else {
        ctx.logger.log(
          "warn",
          "channels.next_question_receipt_persist_failed",
          {
            binding_id: runner.bindingId,
            decision_id: card.decisionId,
            step_index: step.nextState.currentIndex,
          },
        );
      }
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
          const outcome = await sendTextWithRetry(
            runner,
            leadingChunks[i]!,
            runner.outboundSeq,
            undefined,
            sendAuth,
          );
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
          const chunkSaved = await persistQuestionChunkProgress(
            runner,
            ctx,
            qProgress,
            questionWalTarget,
            questionRoomId,
            effectiveSignal,
          );
          if (!chunkSaved) {
            throw new Error("Could not persist next question chunk progress");
          }
        }

        const outcome = await sendCardWithRetry(
          runner,
          {
            text: finalCardText,
            state: step.nextState,
            roomSeq: runner.outboundSeq,
            deferActivation: true,
          },
          sendAuth,
        );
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
        qProgress = {
          ...qProgress,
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
        if (canMutateOwnQuestionWal(runner, questionWalTarget, true)) {
          runner.pendingQuestionDelivery = qProgress;
          await persistSentQuestionReceipt();
        }
      } else {
        const promptChunks = channelText(
          step.nextPrompt,
          runner.adapter.capabilities.maxTextChars,
        );
        let lastSentMessageId: string | number | undefined;
        let lastSentAtMs: number | undefined;
        for (let i = qProgress.sentChunks; i < promptChunks.length; i += 1) {
          const outcome = await sendTextWithRetry(
            runner,
            promptChunks[i]!,
            runner.outboundSeq,
            undefined,
            sendAuth,
          );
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
            const chunkSaved = await persistQuestionChunkProgress(
              runner,
              ctx,
              qProgress,
              questionWalTarget,
              questionRoomId,
              effectiveSignal,
            );
            if (!chunkSaved) {
              throw new Error("Could not persist next question chunk progress");
            }
          } else if (canMutateOwnQuestionWal(runner, questionWalTarget, true)) {
            runner.pendingQuestionDelivery = qProgress;
          }
        }
        sentNextQuestionThisCall = true;
        const sentTextNextState: PendingQuestionCardState = {
          ...(qProgress.nextState ?? computedNextState),
          ...(lastSentAtMs !== undefined ? { promptedAtMs: lastSentAtMs } : {}),
        };
        qProgress = {
          ...qProgress,
          phase: "sent_question",
          cardSent: true,
          nextState: sentTextNextState,
          ...(lastSentMessageId !== undefined
            ? { sentMessageId: lastSentMessageId }
            : {}),
          ...(sendPatch ? { sendPatch } : {}),
          ...(lastSentAtMs !== undefined ? { sentAtMs: lastSentAtMs } : {}),
        };
        if (canMutateOwnQuestionWal(runner, questionWalTarget, true)) {
          runner.pendingQuestionDelivery = qProgress;
          await persistSentQuestionReceipt();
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
      isQuestionWalBlocked(runner, questionWalTarget)
    ) {
      if (
        (!questionRoomId ||
          !runner.roomId ||
          runner.roomId === questionRoomId) &&
        canMutateOwnQuestionWal(runner, questionWalTarget)
      ) {
        await ctx.teamHub.reportStatus(runner.bindingId, {
          ...buildRoomCasFields(runner, questionRoomId).fields,
          adapter_state_patch: { pending_question_delivery: null },
        });
      }
      if (canMutateOwnQuestionWal(runner, questionWalTarget)) {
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
    const clearOwnWalOnCommit = canMutateOwnQuestionWal(
      runner,
      questionWalTarget,
      true,
    );
    const mergedPatch = {
      ...adapterStatePatch,
      ...sendPatch,
      ...(clearOwnWalOnCommit ? { pending_question_delivery: null } : {}),
    };
    const commitCas = buildRoomCasFields(runner, questionRoomId);
    const rateLimitClear = resolveConditionalRateLimitClearFields(
      runner,
      runner.roomId ? questionRoomId : undefined,
      sentNextQuestionThisCall,
      rateLimitSnapshot,
    );
    const saved = await ctx.teamHub.reportStatus(runner.bindingId, {
      ...commitCas.fields,
      ...rateLimitClear.fields,
      ...(commitCas.switchingRoom
        ? { outbound_room_seq: qProgress.roomSeq ?? runner.outboundSeq }
        : {}),
      pending_card: nextState as unknown as Record<string, unknown>,
      touch_inbound: true,
      adapter_state_patch: mergedPatch,
    });
    if (!saved) {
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
    );
    if (canMutateOwnQuestionWal(runner, questionWalTarget)) {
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
      await ctx.teamHub.reportStatus(runner.bindingId, {
        ...buildRoomCasFields(runner, questionRoomId).fields,
        clear_pending_card: true,
        clear_pending_card_decision_id: card.decisionId,
      });
    } else if (runner.pendingCard.decisionId !== card.decisionId) {
      const currentCard = runner.pendingCard;
      const refPatch = runner.adapter.getPendingCardStatePatch?.(currentCard);
      await ctx.teamHub.reportStatus(runner.bindingId, {
        ...buildRoomCasFields(runner, runner.roomId).fields,
        pending_card: currentCard as unknown as Record<string, unknown>,
        ...(refPatch ? { adapter_state_patch: refPatch } : {}),
      });
    }
    ctx.rememberHandledCard(externalId);
    return {
      handled: true,
      patchPersisted: true,
      outcomeKind: "next_question",
    };
  }

  if (!ctx.teamHub.decideCard) {
    return { handled: false, patchPersisted: false };
  }
  const cleanSender = senderExternalId.trim();
  if (!cleanSender) {
    return { handled: true, patchPersisted: false, outcomeKind: "invalid" };
  }
  const activeBeforeSubmit = runner.pendingCard;
  const targetForSubmit: ExpectedPendingCardTarget = expectedTarget ?? {
    decisionId: card.decisionId,
    version: card.version,
    cardKind: card.kind,
    ...(card.kind === "question" ? { stepIndex: card.currentIndex } : {}),
  };
  if (
    !matchesPendingCardTarget(activeBeforeSubmit, targetForSubmit) ||
    isPendingCardSuperseded(runner, activeBeforeSubmit)
  ) {
    return { handled: false, patchPersisted: false, outcomeKind: "stale" };
  }
  // P1-4 final pre-submit checkpoint: verify runner liveness, AbortSignal,
  // airgap state, and TeamHub binding authorization right before submitting.
  const submitRoomGuard = runner.roomId ? cardRoomId : undefined;
  const runnerForSubmitAuth: OutboundRunnerState =
    effectiveSignal && effectiveSignal !== runner.signal
      ? { ...runner, signal: effectiveSignal }
      : runner;
  if (
    effectiveSignal?.aborted ||
    !(await verifyRunnerAuthorized(
      runnerForSubmitAuth,
      {
        teamHub: ctx.teamHub,
        onBindingRevoked: ctx.onBindingRevoked,
      },
      submitRoomGuard,
    ))
  ) {
    throw new Error(
      "Channel binding is no longer authorized to submit decision",
    );
  }
  if (
    !matchesPendingCardTarget(runner.pendingCard, targetForSubmit) ||
    isPendingCardSuperseded(runner, runner.pendingCard)
  ) {
    return { handled: false, patchPersisted: false, outcomeKind: "stale" };
  }
  const approvalMeta = readPendingApprovalReactionMeta(card);
  const outcome =
    step.action === "submit_question"
      ? await ctx.teamHub.decideCard(
          runner.bindingId,
          step.decisionId,
          {
            expected_version: step.version,
            decision: "submit",
            answers: step.answers,
            sender_external_id: cleanSender,
            source: "text_reply",
          },
          effectiveSignal,
        )
      : await ctx.teamHub.decideCard(
          runner.bindingId,
          step.decisionId,
          {
            expected_version: step.version,
            decision: step.decision,
            sender_external_id: cleanSender,
            source: "text_reply",
            ...(approvalMeta.payloadDigest
              ? {
                  expected_payload_digest: approvalMeta.payloadDigest,
                }
              : {}),
          },
          effectiveSignal,
        );

  if (outcome === "error") {
    throw new Error("Could not submit pending card decision");
  }

  if (outcome === "forbidden") {
    ctx.logger.log("warn", "channels.pending_card_decision_forbidden", {
      binding_id: runner.bindingId,
      decision_id: step.decisionId,
    });
    return { handled: true, patchPersisted: false, outcomeKind: "invalid" };
  }

  if (runner.pendingCard?.decisionId === step.decisionId) {
    runner.pendingCard = undefined;
    runner.adapter.syncPendingCard?.(undefined);
  }

  if (outcome === "ok") {
    ctx.rememberHandledCard(externalId);
    const matchingProgress = resolveMatchingOutboundProgressForCard(
      runner,
      card,
    );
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
      : undefined;
    const clearMatchingTransition =
      runner.pendingCardTransition?.decisionId === step.decisionId;
    const submitWalTarget = resolveQuestionDeliveryTargetForRunner(
      runner,
      step.decisionId,
      card,
    );
    const clearMatchingQuestionDelivery = canMutateOwnQuestionWal(
      runner,
      submitWalTarget,
    );
    const finalPatch: Record<string, unknown> = {
      ...adapterStatePatch,
      active_card_ref: null,
      ...(settledProgress ? { outbound_progress: settledProgress } : {}),
      ...(clearMatchingTransition ? { pending_card_transition: null } : {}),
      ...(clearMatchingQuestionDelivery
        ? { pending_question_delivery: null }
        : {}),
    };
    const submitCas = buildRoomCasFields(runner, cardRoomId);
    const saved = await ctx.teamHub.reportStatus(runner.bindingId, {
      ...submitCas.fields,
      touch_inbound: true,
      clear_pending_card: true,
      clear_pending_card_decision_id: step.decisionId,
      adapter_state_patch: finalPatch,
    });
    if (saved) {
      recordRoomCasSuccess(runner, cardRoomId, submitCas);
      if (settledProgress) {
        runner.outboundProgress = settledProgress;
      }
      if (clearMatchingTransition) {
        runner.pendingCardTransition = undefined;
      }
      if (
        clearMatchingQuestionDelivery &&
        canMutateOwnQuestionWal(runner, submitWalTarget)
      ) {
        runner.pendingQuestionDelivery = undefined;
      }
    }
    ctx.setTypingBestEffort(true);
    return { handled: true, patchPersisted: saved, outcomeKind: "submitted" };
  }

  if (outcome === "conflict" || outcome === "not_found") {
    const conflictCas = buildRoomCasFields(runner, cardRoomId);
    const conflictSaved = await ctx.teamHub.reportStatus(runner.bindingId, {
      ...conflictCas.fields,
      clear_pending_card: true,
      clear_pending_card_decision_id: step.decisionId,
    });
    if (conflictSaved) {
      recordRoomCasSuccess(runner, cardRoomId, conflictCas);
    }
    // If a user typed free-form text (or an out-of-range number like "2026")
    // while an old question card was already closed in Linger, deliver it as
    // a normal chat message instead of swallowing it.
    if (card.kind === "question") {
      const currentQuestion = card.questions[card.currentIndex];
      const isValidNumberedPick =
        currentQuestion !== undefined &&
        parseNumberedAnswer(
          trimmedText,
          currentQuestion.input,
          currentQuestion.options.length,
        ) !== undefined;
      if (!isValidNumberedPick) {
        return { handled: false, patchPersisted: false };
      }
    }
    ctx.rememberHandledCard(externalId);
    await ctx.sendNotice(
      "That prompt was already answered or changed in Linger.",
    );
    return { handled: true, patchPersisted: false, outcomeKind: "stale" };
  }

  // forbidden or invalid
  ctx.rememberHandledCard(externalId);
  const invalidCas = buildRoomCasFields(runner, cardRoomId);
  const invalidSaved = await ctx.teamHub.reportStatus(runner.bindingId, {
    ...invalidCas.fields,
    clear_pending_card: true,
    clear_pending_card_decision_id: step.decisionId,
  });
  if (invalidSaved) {
    recordRoomCasSuccess(runner, cardRoomId, invalidCas);
  }
  await ctx.sendNotice("Please open Linger to complete this prompt.");
  return { handled: true, patchPersisted: false, outcomeKind: "invalid" };
}
