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
  advanceEmptyOutboundEvent,
  captureOutboundRateLimitSnapshot,
  clearInFlightOutboundProgress,
  commitConditionalRateLimitClear,
  deliverCardChanged,
  deliverDocument,
  isAbortedSendOutcome,
  isAmbiguousDeliveryOutcome,
  isConfirmedNotSentOutcome,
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
  serializeOutboundEventProgress,
  shouldPauseOnSendFailure,
  stripActiveCardRef,
  withAmbiguousOutboundProgress,
  type AmbiguousOutboundStage,
  type OutboundDeliveryContext,
  type OutboundEventProgress,
  type OutboundRunnerState,
  type OutboundSendAuth,
  type OutboundSendFailure,
} from "./outbound-delivery-helpers.js";
import {
  clearAbortedOutboundIntent,
  createOutboundDeliveryStepWal,
  handlePausedAmbiguousOutbound,
  persistCleanOutboundProgressCheckpoint,
  settleClosedOutboundDecisionCard,
  skipPermanentlyRejectedOutboundEvent,
  suspendUncertainOutboundQuestionWal,
} from "./outbound-delivery-wal.js";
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
import type {
  InternalIMChannelOutboundEvent,
  InternalIMChannelStatusReport,
} from "./teamhub-client.js";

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
    return advanceEmptyOutboundEvent(
      runner,
      eventRoomId,
      event.room_seq,
      ctx,
      shouldClearSupersededPendingCardAtWatermark,
    );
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
    return advanceEmptyOutboundEvent(
      runner,
      eventRoomId,
      event.room_seq,
      ctx,
      shouldClearSupersededPendingCardAtWatermark,
    );
  }

  const deferredWatermark = Boolean(caps.commitWatermarkAfterDelivery);
  let progress: OutboundEventProgress | undefined;
  if (deferredWatermark) {
    const reuseExistingProgress = Boolean(
      runner.outboundProgress &&
      runner.outboundProgress.roomId === eventRoomId &&
      runner.outboundProgress.roomSeq === event.room_seq,
    );
    progress = reuseExistingProgress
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
    if (!reuseExistingProgress) {
      runner.armedCardProgressKey = undefined;
    }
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
    const hasOlderSupersededCard = Boolean(
      runner.pendingCard &&
      runner.pendingCard.decisionId !== nextPendingCard.decisionId &&
      !isPendingCardNewerThanEventSeq(runner, eventRoomId, event.room_seq),
    );
    return settleClosedOutboundDecisionCard(
      runner,
      event,
      ctx,
      eventRoomId,
      nextPendingCard,
      {
        progress,
        deferredWatermark,
        hasAdvancedQuestionWal,
        hasOlderSupersededCard,
        roomCas: roomCas(),
      },
    );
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
    return suspendUncertainOutboundQuestionWal(
      runner,
      event,
      ctx,
      eventRoomId,
      nextPendingCard,
      deferredWatermark,
      roomCas(),
    );
  }

  const skipCardSend = cardAlreadyAdvanced || hasAdvancedQuestionWal;

  if (progress?.ambiguousDelivery || progress?.inFlightIntent) {
    return handlePausedAmbiguousOutbound(
      runner,
      event,
      ctx,
      eventRoomId,
      progress,
      roomCas(),
    );
  }

  // If a prior step (e.g. chunk 0) succeeded 2xx or failed confirmed-not-sent,
  // clearing `inFlightIntent` locally while TeamHub returned 503 for its clean
  // checkpoint, DB may still hold that prior step's old `inFlightIntent`.
  // Flush and confirm the clean checkpoint BEFORE entering the next step's
  // preflight, auth `GET /active`, or media download.
  if (deferredWatermark && progress?.checkpointPersistPending) {
    const flushed = await persistCleanOutboundProgressCheckpoint(
      runner,
      ctx,
      eventRoomId,
      progress,
      undefined,
      roomCas(),
    );
    if (!flushed) {
      return false;
    }
    progress = flushed;
  }

  // Check adapter pre-flight readiness BEFORE advancing outbound_room_seq so
  // local cooldowns or an unknown recipient never permanently burn messages.
  if (!skipCardSend && runner.adapter.canSend) {
    const preflight = runner.adapter.canSend();
    if (!preflight.ok) {
      if (!isRunnerActive(runner, eventRoomId)) return false;
      const canonicalCooldown = recordRunnerSendFailureRateLimitState(
        runner,
        preflight,
      );
      await reportSendFailure(
        ctx,
        runner.bindingId,
        preflight,
        undefined,
        roomCas(),
        canonicalCooldown,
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
    ambiguousStep?: {
      readonly stage: AmbiguousOutboundStage;
      readonly index: number;
    },
  ): Promise<false> => {
    if (!isRunnerActive(runner, eventRoomId)) return false;
    const isAmbiguous = isAmbiguousDeliveryOutcome(failure);
    const canonicalCooldown = recordRunnerSendFailureRateLimitState(
      runner,
      isAmbiguous
        ? { ...failure, runtimeStatus: failure.runtimeStatus ?? "error" }
        : failure,
    );
    const hadInFlightIntent = Boolean(progress?.inFlightIntent);
    const preserveInFlightAmbiguity =
      ambiguousStep !== undefined &&
      (isAmbiguous ||
        (persistInFlightIntent && !isConfirmedNotSentOutcome(failure)));
    if (deferredWatermark && progress) {
      if (preserveInFlightAmbiguity) {
        progress = withAmbiguousOutboundProgress(
          progress,
          ambiguousStep.stage,
          ambiguousStep.index,
          failure.errorCode,
          true,
        );
      } else {
        progress = clearInFlightOutboundProgress(progress);
      }
      runner.outboundProgress = progress;
    }
    const failurePatch =
      deferredWatermark && progress
        ? {
            ...adapterStatePatch,
            outbound_progress: serializeOutboundEventProgress(progress),
          }
        : adapterStatePatch;
    const persisted = await reportSendFailure(
      ctx,
      runner.bindingId,
      failure,
      failurePatch,
      roomCas(),
      canonicalCooldown,
    );
    if (
      !persisted &&
      deferredWatermark &&
      progress &&
      hadInFlightIntent &&
      !preserveInFlightAmbiguity
    ) {
      const pendingCheckpoint: OutboundEventProgress = {
        ...progress,
        checkpointPersistPending: true,
        ...(adapterStatePatch
          ? { pendingCheckpointPatch: adapterStatePatch }
          : {}),
      };
      progress = pendingCheckpoint;
      runner.outboundProgress = pendingCheckpoint;
    }
    if (
      persisted &&
      deferredWatermark &&
      progress &&
      isAmbiguous &&
      progress.ambiguousPersistPending
    ) {
      const { ambiguousPersistPending: _pending, ...settled } = progress;
      progress = settled;
      runner.outboundProgress = settled;
    }
    if (failure.cooldownSec && failure.cooldownSec > 0) {
      ctx.scheduleRetry?.(runner, failure.cooldownSec * 1000);
    }
    return false;
  };

  const skipPermanentlyRejectedEvent = (
    failure: OutboundSendFailure,
  ): Promise<boolean> =>
    skipPermanentlyRejectedOutboundEvent(
      runner,
      event,
      ctx,
      eventRoomId,
      failure,
      {
        nextPendingCard,
        skipCardSend,
        deferredWatermark,
        adapterStatePatch,
        roomCas: roomCas(),
      },
    );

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
  const initialTransitionPersisted =
    !expectedTransition ||
    cardPreviouslySent ||
    isSamePendingCardTransition(
      runner.pendingCardTransition,
      expectedTransition,
    );
  const persistInFlightIntent = Boolean(
    deferredWatermark && caps.persistInFlightIntentBeforeSend,
  );
  const { makeStepBarrier, checkpointCompletedStep } =
    createOutboundDeliveryStepWal({
      runner,
      ctx,
      eventRoomId,
      roomSeq: event.room_seq,
      messageId: event.message_id,
      deferredWatermark,
      persistInFlightIntent,
      expectedTransition,
      initialTransitionPersisted,
      getProgress: () => progress,
      setProgress: (next) => {
        progress = next;
      },
      getAdapterStatePatch: () => adapterStatePatch,
      roomCas,
    });

  const sendAuth: OutboundSendAuth = { ctx, eventRoomId };
  const rateLimitSnapshot = captureOutboundRateLimitSnapshot(runner);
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
      const includeCardTransition = Boolean(
        nextPendingCard && (i >= firstCardChunkIndex || i === startChunk),
      );
      const chunkBarrier = makeStepBarrier("chunk", i, includeCardTransition);
      const outcome = await sendTextWithRetry(
        runner,
        chunks[i]!,
        event.room_seq,
        event.message_id,
        sendAuth,
        chunkBarrier.beforePhysicalSend,
        chunkBarrier.disarmPhysicalSend,
      );
      if (!outcome.ok) {
        if (isAbortedSendOutcome(outcome)) {
          progress = await clearAbortedOutboundIntent(
            runner,
            ctx,
            eventRoomId,
            progress,
            isConfirmedNotSentOutcome(outcome),
            adapterStatePatch,
            roomCas(),
          );
          return false;
        }
        if (isPermanentSendRejection(outcome)) {
          return skipPermanentlyRejectedEvent(outcome);
        }
        return reportFailureAndPause(outcome, { stage: "chunk", index: i });
      }
      sentAnyOutbound = true;
      if (outcome.externalMessageId) {
        recordOutboundMessageId(outcome.externalMessageId);
      }
      mergeAdapterStatePatch(stripActiveCardRef(outcome.adapterStatePatch));
      if (progress) {
        progress = clearInFlightOutboundProgress({
          ...progress,
          sentChunks: i + 1,
        });
        runner.outboundProgress = progress;
        const hasMoreStepsAfterChunk =
          i + 1 < chunks.length ||
          Boolean(
            interactiveCardPrompt && nextPendingCard && !progress.cardSent,
          ) ||
          hasTrailingMedia;
        if (!(await checkpointCompletedStep(hasMoreStepsAfterChunk))) {
          return false;
        }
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
    const cardBarrier = makeStepBarrier("card", 0, true);
    const cardOutcome = await sendCardWithRetry(
      runner,
      {
        text: interactiveCardPrompt,
        state: nextPendingCard,
        roomSeq: event.room_seq,
        ...(event.message_id ? { teamHubMessageId: event.message_id } : {}),
      },
      sendAuth,
      cardBarrier.beforePhysicalSend,
      cardBarrier.disarmPhysicalSend,
    );
    if (!cardOutcome.ok) {
      if (isAbortedSendOutcome(cardOutcome)) {
        progress = await clearAbortedOutboundIntent(
          runner,
          ctx,
          eventRoomId,
          progress,
          isConfirmedNotSentOutcome(cardOutcome),
          adapterStatePatch,
          roomCas(),
        );
        return false;
      }
      if (isPermanentSendRejection(cardOutcome)) {
        return skipPermanentlyRejectedEvent(cardOutcome);
      }
      return reportFailureAndPause(cardOutcome, { stage: "card", index: 0 });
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
      progress = clearInFlightOutboundProgress({
        ...progress,
        cardSent: true,
        cardPersisted: false,
        ...(cardOutcome.sentAtMs !== undefined
          ? { cardPromptedAtMs: cardOutcome.sentAtMs }
          : {}),
        ...(cardOutcome.adapterStatePatch
          ? { cardStatePatch: cardOutcome.adapterStatePatch }
          : {}),
      });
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
          rateLimitSnapshot,
        );
        return {
          writtenCard: atomic.pendingCard,
          clearedStalePreCard: clearStalePreCard,
          clearedStaleQuestionDelivery: clearStaleQuestionDelivery,
          rateLimitClear,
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
        const reportCardStatus = async (
          report: InternalIMChannelStatusReport,
        ): Promise<{
          readonly ok: boolean;
          readonly runtimeCleared?: boolean;
        }> => {
          if (ctx.teamHub.reportStatusDetailed) {
            const res = await ctx.teamHub.reportStatusDetailed(
              runner.bindingId,
              report,
            );
            return {
              ok: res.ok,
              ...(res.runtimeCleared !== undefined
                ? { runtimeCleared: res.runtimeCleared }
                : {}),
            };
          }
          return {
            ok: await ctx.teamHub.reportStatus(runner.bindingId, report),
          };
        };
        let cardRes = await reportCardStatus(cardAttempt.report);
        if (!cardRes.ok && isRunnerActive(runner, eventRoomId)) {
          cardAttempt = buildCardReport();
          cardRes = await reportCardStatus(cardAttempt.report);
        }
        cardPersisted = cardRes.ok;
        if (cardPersisted) {
          await commitConditionalRateLimitClear(
            runner,
            ctx.teamHub,
            cardAttempt.rateLimitClear,
            roomCas(),
            cardRes.runtimeCleared,
          );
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
    const hasMoreAfterHtml =
      i + 1 < htmlAttachments.length || documents.length > 0;
    const htmlBarrier = makeStepBarrier("html_attachment", i);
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
      htmlBarrier.beforePhysicalSend,
      htmlBarrier.disarmPhysicalSend,
    );
    if (outcome.ok) {
      sentAnyOutbound = true;
      mergeAdapterStatePatch(outcome.adapterStatePatch);
      if (progress) {
        progress = clearInFlightOutboundProgress({
          ...progress,
          sentHtmlAttachments: i + 1,
        });
        runner.outboundProgress = progress;
        if (!(await checkpointCompletedStep(hasMoreAfterHtml))) {
          return false;
        }
      }
      continue;
    }
    if (isAbortedSendOutcome(outcome)) {
      progress = await clearAbortedOutboundIntent(
        runner,
        ctx,
        eventRoomId,
        progress,
        isConfirmedNotSentOutcome(outcome),
        adapterStatePatch,
        roomCas(),
      );
      return false;
    }
    if (!isRunnerActive(runner, eventRoomId)) {
      return false;
    }
    ctx.logger.log("warn", "channels.outbound_html_attachment_send_failed", {
      binding_id: runner.bindingId,
      filename: attachment.filename,
      error_code: outcome.errorCode,
    });
    if (shouldPauseOnSendFailure(outcome)) {
      return reportFailureAndPause(outcome, {
        stage: "html_attachment",
        index: i,
      });
    }
    if (progress?.inFlightIntent && isConfirmedNotSentOutcome(outcome)) {
      progress = await clearAbortedOutboundIntent(
        runner,
        ctx,
        eventRoomId,
        progress,
        true,
        adapterStatePatch,
        roomCas(),
      );
      if (progress?.checkpointPersistPending) {
        return false;
      }
    }
    const htmlFallbackBarrier = makeStepBarrier("html_fallback", i);
    const fallback = await sendTextWithRetry(
      runner,
      `Open Linger to view HTML page: ${attachment.filename}`,
      event.room_seq,
      event.message_id,
      sendAuth,
      htmlFallbackBarrier.beforePhysicalSend,
      htmlFallbackBarrier.disarmPhysicalSend,
    );
    if (fallback.ok) {
      sentAnyOutbound = true;
      mergeAdapterStatePatch(fallback.adapterStatePatch);
      if (progress) {
        progress = clearInFlightOutboundProgress({
          ...progress,
          sentHtmlAttachments: i + 1,
        });
        runner.outboundProgress = progress;
        if (!(await checkpointCompletedStep(hasMoreAfterHtml))) {
          return false;
        }
      }
    } else if (isAbortedSendOutcome(fallback)) {
      progress = await clearAbortedOutboundIntent(
        runner,
        ctx,
        eventRoomId,
        progress,
        isConfirmedNotSentOutcome(fallback),
        adapterStatePatch,
        roomCas(),
      );
      return false;
    } else if (isPermanentSendRejection(fallback)) {
      ctx.logger.log("warn", "channels.outbound_html_fallback_rejected", {
        binding_id: runner.bindingId,
        room_seq: event.room_seq,
        filename: attachment.filename,
        error_code: fallback.errorCode,
      });
      if (progress) {
        progress = clearInFlightOutboundProgress({
          ...progress,
          sentHtmlAttachments: i + 1,
        });
        runner.outboundProgress = progress;
        if (!(await checkpointCompletedStep(hasMoreAfterHtml))) {
          return false;
        }
      }
    } else {
      return reportFailureAndPause(fallback, {
        stage: "html_fallback",
        index: i,
      });
    }
  }

  const startDoc = progress ? progress.sentDocuments : 0;
  for (let i = startDoc; i < documents.length; i += 1) {
    const doc = documents[i]!;
    const hasMoreAfterDoc = i + 1 < documents.length;
    const docBarrier = makeStepBarrier("document", i);
    const delivery = await deliverDocument(
      runner,
      ctx,
      eventRoomId,
      doc.document_id,
      doc.filename,
      doc.media_type,
      event.room_seq,
      event.message_id,
      docBarrier.beforePhysicalSend,
      docBarrier.disarmPhysicalSend,
    );
    mergeAdapterStatePatch(delivery.adapterStatePatch);
    if (delivery.aborted || !isRunnerActive(runner, eventRoomId)) {
      if (delivery.aborted) {
        progress = await clearAbortedOutboundIntent(
          runner,
          ctx,
          eventRoomId,
          progress,
          Boolean(delivery.confirmedNotSent),
          adapterStatePatch,
          roomCas(),
        );
      }
      return false;
    }
    if (delivery.fatalFailure) {
      return reportFailureAndPause(delivery.fatalFailure, {
        stage: "document",
        index: i,
      });
    }
    if (delivery.delivered) {
      sentAnyOutbound = true;
    }
    if (!delivery.delivered) {
      if (progress?.inFlightIntent) {
        progress = await clearAbortedOutboundIntent(
          runner,
          ctx,
          eventRoomId,
          progress,
          true,
          adapterStatePatch,
          roomCas(),
        );
        if (progress?.checkpointPersistPending) {
          return false;
        }
      }
      const docFallbackBarrier = makeStepBarrier("document_fallback", i);
      const fallback = await sendTextWithRetry(
        runner,
        `Open Linger to view document: ${doc.filename}`,
        event.room_seq,
        event.message_id,
        sendAuth,
        docFallbackBarrier.beforePhysicalSend,
        docFallbackBarrier.disarmPhysicalSend,
      );
      if (fallback.ok) {
        sentAnyOutbound = true;
        mergeAdapterStatePatch(fallback.adapterStatePatch);
      } else if (isAbortedSendOutcome(fallback)) {
        progress = await clearAbortedOutboundIntent(
          runner,
          ctx,
          eventRoomId,
          progress,
          isConfirmedNotSentOutcome(fallback),
          adapterStatePatch,
          roomCas(),
        );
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
        return reportFailureAndPause(fallback, {
          stage: "document_fallback",
          index: i,
        });
      }
    }
    if (progress) {
      progress = clearInFlightOutboundProgress({
        ...progress,
        sentDocuments: i + 1,
      });
      runner.outboundProgress = progress;
      if (!(await checkpointCompletedStep(hasMoreAfterDoc))) {
        return false;
      }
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
          (runner.pendingQuestionDelivery || clearSupersededPreCard) &&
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
      rateLimitSnapshot,
    );
    return {
      writtenCard: atomic.pendingCard,
      clearedSupersededCard: clearSupersededCard,
      clearedStaleQuestionDelivery: clearStaleQuestionDelivery,
      clearedTransition: clearTransition,
      rateLimitClear,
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
  const reportPostAttempt = async (
    report: InternalIMChannelStatusReport,
  ): Promise<{ readonly ok: boolean; readonly runtimeCleared?: boolean }> => {
    if (ctx.teamHub.reportStatusDetailed) {
      const res = await ctx.teamHub.reportStatusDetailed(
        runner.bindingId,
        report,
      );
      return {
        ok: res.ok,
        ...(res.runtimeCleared !== undefined
          ? { runtimeCleared: res.runtimeCleared }
          : {}),
      };
    }
    return { ok: await ctx.teamHub.reportStatus(runner.bindingId, report) };
  };
  let postRes = await reportPostAttempt(postAttempt.report);
  if (
    !postRes.ok &&
    (Boolean(postAttempt.writtenCard) ||
      postAttempt.clearedSupersededCard ||
      deferredWatermark) &&
    isRunnerActive(runner, eventRoomId)
  ) {
    // Re-read current card step on retry so an in-flight Q1 -> Q2 advance is
    // never overwritten by a stale Q1 payload.
    postAttempt = buildPostReport();
    postRes = await reportPostAttempt(postAttempt.report);
  }
  const saved = postRes.ok;
  if (deferredWatermark) {
    if (!saved || !isRunnerActive(runner, eventRoomId)) return false;
    runner.outboundSeq = event.room_seq;
    runner.outboundProgress = undefined;
    runner.armedCardProgressKey = undefined;
  }
  if (saved) {
    await commitConditionalRateLimitClear(
      runner,
      ctx.teamHub,
      postAttempt.rateLimitClear,
      roomCas(),
      postRes.runtimeCleared,
    );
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
