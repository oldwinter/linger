import {
  advancePendingCard,
  parseNumberedAnswer,
  type PendingCardState,
} from "@linger/service-kit/channel-bridge";

import type { CardActionOutcome } from "./adapter.js";
import {
  verifyRunnerAuthorized,
  type OutboundEventProgress,
  type OutboundRunnerState,
} from "./outbound-delivery-helpers.js";
import {
  matchesPendingCardTarget,
  readPendingCardOriginMeta,
  type ExpectedPendingCardTarget,
} from "./pending-card-codec.js";
import { handleNextQuestionStep } from "./pending-question-step.js";
import {
  buildPinnedSameRoomCardClearCasFields,
  buildRoomCasFields,
  canMutateOwnQuestionWal,
  reconcilePendingQuestionDeliveryCommit,
  recordRoomCasSuccess,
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

const MAX_HANDLED_CARD_IDS = 100;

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
    !runner.pendingQuestionDelivery.confirmedNotSent &&
    runner.pendingQuestionDelivery.inFlightChunk === undefined &&
    runner.pendingQuestionDelivery.sentChunks >= 0 &&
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

  const cursorBased = typeof adapterStatePatch?.cursor === "string";
  if (cursorBased) {
    const priorHandled = runner.handledCardExternalIds
      ? [...runner.handledCardExternalIds]
      : [];
    const nextHandled = priorHandled.includes(externalId)
      ? priorHandled
      : [...priorHandled, externalId];
    adapterStatePatch = {
      ...adapterStatePatch,
      handled_card_ids: nextHandled.slice(-MAX_HANDLED_CARD_IDS),
    };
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
    return handleNextQuestionStep({
      runner,
      ctx,
      card,
      step,
      externalId,
      adapterStatePatch,
      expectedTarget,
      cardRoomId,
      effectiveSignal,
    });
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
  const preSubmitPersistedRoomId = runner.persistedOutboundRoomId;
  const preSubmitRoomEpoch = runner.outboundRoomEpoch;
  // Pin the external reply before TeamHub can close the decision. A crash
  // between that side effect and cursor commit may retry only this version.
  if (cursorBased) {
    const claim = {
      external_id: externalId,
      decision_id: step.decisionId,
      version: step.version,
    };
    if (
      !(await ctx.teamHub.reportStatus(runner.bindingId, {
        adapter_state_patch: { card_claim: claim },
      }))
    ) {
      throw new Error("Could not persist decision receipt");
    }
    runner.cardClaim = claim;
  }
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

  if (outcome === "forbidden" && !cursorBased) {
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
    if (!saved && cursorBased) {
      throw new Error("Could not persist decision cursor");
    }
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
    const roomChanged = Boolean(
      (cardRoomId && runner.roomId && runner.roomId !== cardRoomId) ||
      (cardRoomId &&
        runner.persistedOutboundRoomId &&
        runner.persistedOutboundRoomId !== cardRoomId) ||
      (preSubmitRoomEpoch !== undefined &&
        runner.outboundRoomEpoch !== undefined &&
        runner.outboundRoomEpoch !== preSubmitRoomEpoch),
    );
    let saved = false;
    if (!roomChanged) {
      const conflictCasFields = buildPinnedSameRoomCardClearCasFields(
        cardRoomId,
        preSubmitPersistedRoomId,
        preSubmitRoomEpoch,
      );
      if (conflictCasFields) {
        saved = await ctx.teamHub.reportStatus(runner.bindingId, {
          ...conflictCasFields,
          clear_pending_card: true,
          clear_pending_card_decision_id: step.decisionId,
          ...(cursorBased && adapterStatePatch
            ? { adapter_state_patch: adapterStatePatch }
            : {}),
        });
      } else if (cursorBased) {
        saved = await ctx.teamHub.reportStatus(runner.bindingId, {
          clear_pending_card: true,
          clear_pending_card_decision_id: step.decisionId,
          ...(adapterStatePatch
            ? { adapter_state_patch: adapterStatePatch }
            : {}),
        });
      }
    } else if (cursorBased) {
      saved = await ctx.teamHub.reportStatus(runner.bindingId, {
        clear_pending_card: true,
        clear_pending_card_decision_id: step.decisionId,
        ...(adapterStatePatch
          ? { adapter_state_patch: adapterStatePatch }
          : {}),
      });
    }
    if (!saved && cursorBased) {
      throw new Error("Could not persist decision cursor");
    }
    // Adapters without cursors can still pass free-form replies to closed
    // prompts through as chat. A claimed reply can never change meaning.
    if (!cursorBased && card.kind === "question") {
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
    return {
      handled: true,
      patchPersisted: cursorBased && saved,
      outcomeKind: "stale",
    };
  }

  // forbidden or invalid
  const invalidRoomChanged = Boolean(
    (cardRoomId && runner.roomId && runner.roomId !== cardRoomId) ||
    (cardRoomId &&
      runner.persistedOutboundRoomId &&
      runner.persistedOutboundRoomId !== cardRoomId) ||
    (preSubmitRoomEpoch !== undefined &&
      runner.outboundRoomEpoch !== undefined &&
      runner.outboundRoomEpoch !== preSubmitRoomEpoch),
  );
  let invalidSaved = false;
  if (!invalidRoomChanged) {
    const invalidCasFields = buildPinnedSameRoomCardClearCasFields(
      cardRoomId,
      preSubmitPersistedRoomId,
      preSubmitRoomEpoch,
    );
    if (invalidCasFields) {
      invalidSaved = await ctx.teamHub.reportStatus(runner.bindingId, {
        ...invalidCasFields,
        clear_pending_card: true,
        clear_pending_card_decision_id: step.decisionId,
        ...(cursorBased && adapterStatePatch
          ? { adapter_state_patch: adapterStatePatch }
          : {}),
      });
    } else if (cursorBased) {
      invalidSaved = await ctx.teamHub.reportStatus(runner.bindingId, {
        clear_pending_card: true,
        clear_pending_card_decision_id: step.decisionId,
        ...(adapterStatePatch
          ? { adapter_state_patch: adapterStatePatch }
          : {}),
      });
    }
  } else if (cursorBased) {
    invalidSaved = await ctx.teamHub.reportStatus(runner.bindingId, {
      clear_pending_card: true,
      clear_pending_card_decision_id: step.decisionId,
      ...(adapterStatePatch ? { adapter_state_patch: adapterStatePatch } : {}),
    });
  }
  if (!invalidSaved && cursorBased) {
    throw new Error("Could not persist decision cursor");
  }
  ctx.rememberHandledCard(externalId);
  await ctx.sendNotice("Please open Linger to complete this prompt.");
  return {
    handled: true,
    patchPersisted: cursorBased && invalidSaved,
    outcomeKind: "invalid",
  };
}
