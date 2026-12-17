import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import type {
  CardCallbackDeferralProbe,
  InboundCardAction,
} from "./adapter.js";
import {
  channelCardDecisionTag,
  matchesChannelPersistedCardRefProbe,
  parseAnyMessageId,
  parseChannelPersistedCardRef,
  sameChannelMessageId,
} from "./card-ref.js";
import {
  extractActiveCardRef,
  isRunnerActive,
  isSamePendingCardStep,
  syncRecoveredActiveCardRefToAdapter,
  type OutboundRunnerState,
} from "./outbound-delivery-helpers.js";
import {
  findSupersedingQuestionDeliveryWal,
  isQuestionDeliveryProtectedForEvent,
  readPendingCardOriginMeta,
  type ExpectedPendingCardTarget,
  type PendingCardTransition,
  type PendingQuestionDeliveryProgress,
  type QuestionDeliveryWalTarget,
} from "./pending-card-codec.js";

/**
 * Resolves the `(roomId, roomSeq, decisionId)` ownership coordinates of a
 * pending card on a runner for strict WAL dominance checks.
 */
export function resolveQuestionDeliveryTargetForRunner(
  runner: OutboundRunnerState,
  decisionId: string,
  card?: PendingCardState,
): QuestionDeliveryWalTarget {
  const cardOrigin = readPendingCardOriginMeta(card);
  const transition =
    runner.pendingCardTransition &&
    runner.pendingCardTransition.decisionId === decisionId &&
    (!card || runner.pendingCardTransition.version === card.version)
      ? runner.pendingCardTransition
      : undefined;
  const progress = runner.outboundProgress;
  const matchingProgress =
    progress &&
    ((transition !== undefined &&
      transition.roomId === progress.roomId &&
      transition.roomSeq === progress.roomSeq) ||
      (card !== undefined &&
        runner.armedCardProgressKey ===
          `${progress.roomId}:${String(progress.roomSeq)}:${card.decisionId}:${String(card.version)}`) ||
      (cardOrigin.roomSeq !== undefined &&
        cardOrigin.roomSeq === progress.roomSeq &&
        (!cardOrigin.roomId || cardOrigin.roomId === progress.roomId)))
      ? progress
      : undefined;
  const roomId =
    transition?.roomId ??
    matchingProgress?.roomId ??
    cardOrigin.roomId ??
    runner.roomId;
  const explicitOriginSeq =
    cardOrigin.roomSeq !== undefined &&
    (!cardOrigin.roomId || !roomId || cardOrigin.roomId === roomId)
      ? cardOrigin.roomSeq
      : undefined;
  const exactRoomSeq =
    transition?.roomSeq ?? matchingProgress?.roomSeq ?? explicitOriginSeq;
  if (exactRoomSeq !== undefined) {
    return { roomId, roomSeq: exactRoomSeq, decisionId };
  }
  const fallbackSeq =
    roomId && roomId === runner.roomId ? runner.outboundSeq : undefined;
  return {
    roomId,
    roomSeq: fallbackSeq,
    decisionId,
    ...(fallbackSeq !== undefined ? { roomSeqIsUpperBound: true } : {}),
  };
}

/**
 * Returns the runner's `pendingQuestionDelivery` WAL when it belongs to a
 * different, newer card in the same room that supersedes `decisionId`.
 */
export function findSupersedingQuestionWalForCard(
  runner: OutboundRunnerState,
  decisionId: string,
  card?: PendingCardState,
): PendingQuestionDeliveryProgress | undefined {
  return findSupersedingQuestionDeliveryWal(
    runner.pendingQuestionDelivery,
    resolveQuestionDeliveryTargetForRunner(runner, decisionId, card),
    { initialOutboundSynced: runner.initialOutboundSynced },
  );
}

/**
 * Returns true when an active in-room `outboundProgress` record proves that a
 * newer card (different from `card`) has already been dispatched at a higher
 * or unpersisted room sequence.
 */
export function isPendingCardSupersededByOutboundProgress(
  runner: OutboundRunnerState,
  card: PendingCardState | undefined,
): boolean {
  if (!card) return false;
  const progress = runner.outboundProgress;
  if (!progress || !progress.cardSent) return false;
  const cardOrigin = readPendingCardOriginMeta(card);
  if (cardOrigin.roomId && progress.roomId !== cardOrigin.roomId) return false;
  if (runner.roomId && progress.roomId !== runner.roomId) return false;
  if (
    (cardOrigin.roomSeq !== undefined &&
      progress.roomSeq <= cardOrigin.roomSeq) ||
    progress.roomSeq < runner.outboundSeq
  ) {
    return false;
  }

  const progressRef = extractActiveCardRef(progress.cardStatePatch);
  const progressRefDecisionId =
    progressRef &&
    typeof progressRef.decisionId === "string" &&
    progressRef.decisionId.trim() !== ""
      ? progressRef.decisionId.trim()
      : undefined;
  if (progressRefDecisionId && progressRefDecisionId !== card.decisionId) {
    return (
      cardOrigin.roomSeq !== undefined ||
      progress.roomSeq > runner.outboundSeq ||
      !progress.cardPersisted
    );
  }

  const cardArmedKey = `${progress.roomId}:${String(progress.roomSeq)}:${card.decisionId}:${String(card.version)}`;
  const progressMatchesCard =
    runner.armedCardProgressKey === cardArmedKey ||
    (runner.pendingCardTransition?.decisionId === card.decisionId &&
      runner.pendingCardTransition.roomId === progress.roomId &&
      runner.pendingCardTransition.roomSeq === progress.roomSeq) ||
    progressRefDecisionId === card.decisionId ||
    (runner.pendingQuestionDelivery?.decisionId === card.decisionId &&
      runner.pendingQuestionDelivery.roomSeq === progress.roomSeq);
  if (progressMatchesCard) {
    return false;
  }
  if (cardOrigin.roomSeq !== undefined) {
    return true;
  }
  return !progress.cardPersisted && progress.roomSeq >= runner.outboundSeq;
}

/**
 * Returns true when `card` is already superseded by a foreign room, an
 * unsettled newer `pendingCardTransition`, a newer same-room
 * `pendingQuestionDelivery` WAL, or a newer card's `outboundProgress`.
 */
export function isPendingCardSuperseded(
  runner: OutboundRunnerState,
  card: PendingCardState | undefined,
): boolean {
  if (!card) return false;
  const cardOrigin = readPendingCardOriginMeta(card);
  if (
    cardOrigin.roomId &&
    runner.roomId &&
    cardOrigin.roomId !== runner.roomId
  ) {
    return true;
  }
  if (
    runner.pendingCardTransition &&
    (!runner.roomId || runner.pendingCardTransition.roomId === runner.roomId) &&
    runner.pendingCardTransition.decisionId !== card.decisionId
  ) {
    return true;
  }
  if (
    findSupersedingQuestionWalForCard(runner, card.decisionId, card) !==
    undefined
  ) {
    return true;
  }
  return isPendingCardSupersededByOutboundProgress(runner, card);
}

/**
 * Returns true ONLY when `runner.pendingCard` is provably from a strictly
 * higher `room_seq > eventRoomSeq` in `eventRoomId` (never true for an older
 * pre-transition card waiting to be replaced).
 */
export function isPendingCardNewerThanEventSeq(
  runner: OutboundRunnerState,
  eventRoomId: string,
  eventRoomSeq: number,
): boolean {
  const card = runner.pendingCard;
  if (!card) return false;
  const cardOrigin = readPendingCardOriginMeta(card);
  if (
    cardOrigin.roomSeq !== undefined &&
    (!cardOrigin.roomId || cardOrigin.roomId === eventRoomId) &&
    cardOrigin.roomSeq > eventRoomSeq
  ) {
    return true;
  }
  if (
    runner.pendingCardTransition &&
    runner.pendingCardTransition.roomId === eventRoomId &&
    runner.pendingCardTransition.decisionId === card.decisionId &&
    runner.pendingCardTransition.roomSeq > eventRoomSeq
  ) {
    return true;
  }
  if (
    runner.pendingQuestionDelivery &&
    runner.pendingQuestionDelivery.roomId === eventRoomId &&
    runner.pendingQuestionDelivery.decisionId === card.decisionId &&
    runner.pendingQuestionDelivery.roomSeq !== undefined &&
    runner.pendingQuestionDelivery.roomSeq > eventRoomSeq
  ) {
    return true;
  }
  if (
    runner.outboundProgress &&
    runner.outboundProgress.roomId === eventRoomId &&
    runner.outboundProgress.roomSeq > eventRoomSeq
  ) {
    const progressRef = extractActiveCardRef(
      runner.outboundProgress.cardStatePatch,
    );
    const progressMatchesCard =
      runner.armedCardProgressKey?.startsWith(
        `${eventRoomId}:${String(runner.outboundProgress.roomSeq)}:${card.decisionId}:`,
      ) === true || progressRef?.decisionId === card.decisionId;
    if (progressMatchesCard) {
      return true;
    }
  }
  return false;
}

export interface WatermarkSupersededCardClear {
  readonly clearCard: boolean;
  readonly clearQuestionDelivery: boolean;
  readonly clearOutboundProgress: boolean;
}

/**
 * Determines whether advancing `eventRoomId`'s watermark to `nextSeq` MUST
 * atomically clear a superseded `pending_card` + `active_card_ref` (while
 * preserving any superseding card's own `pending_question_delivery` WAL and
 * never clearing an unattributed/newer third-party Card C).
 */
export function shouldClearSupersededPendingCardAtWatermark(
  runner: OutboundRunnerState,
  eventRoomId: string,
  nextSeq: number,
  clearTransition: boolean,
): WatermarkSupersededCardClear {
  const dueTransition =
    clearTransition &&
    runner.pendingCardTransition &&
    runner.pendingCardTransition.roomId === eventRoomId &&
    runner.pendingCardTransition.roomSeq <= nextSeq
      ? runner.pendingCardTransition
      : undefined;

  const card = runner.pendingCard;
  const cardOrigin = readPendingCardOriginMeta(card);
  const localRefDecisionId =
    typeof runner.initialActiveCardRef?.decisionId === "string" &&
    runner.initialActiveCardRef.decisionId.trim()
      ? runner.initialActiveCardRef.decisionId.trim()
      : undefined;
  const cardStrictlyNewerThanDueTransition = Boolean(
    dueTransition &&
    card &&
    cardOrigin.roomSeq !== undefined &&
    (!cardOrigin.roomId || cardOrigin.roomId === eventRoomId) &&
    cardOrigin.roomSeq > dueTransition.roomSeq,
  );
  const cardProvablySupersededByDueTransition = Boolean(
    dueTransition &&
    card &&
    card.decisionId !== dueTransition.decisionId &&
    !cardStrictlyNewerThanDueTransition &&
    ((cardOrigin.roomId !== undefined && cardOrigin.roomId !== eventRoomId) ||
      (cardOrigin.roomSeq !== undefined &&
        cardOrigin.roomSeq <= dueTransition.roomSeq) ||
      (dueTransition.supersededCardId !== undefined &&
        card.decisionId === dueTransition.supersededCardId)),
  );
  const refProvablySupersededByDueTransition = Boolean(
    dueTransition &&
    !card &&
    dueTransition.supersededCardId !== undefined &&
    (!localRefDecisionId ||
      localRefDecisionId === dueTransition.supersededCardId),
  );
  const preTransitionSuperseded =
    cardProvablySupersededByDueTransition ||
    refProvablySupersededByDueTransition;
  const foreignRoomCard = Boolean(
    card && cardOrigin.roomId && cardOrigin.roomId !== eventRoomId,
  );
  const supersedingWal = card
    ? findSupersedingQuestionWalForCard(runner, card.decisionId, card)
    : undefined;
  const walSupersededAtSeq = Boolean(
    supersedingWal &&
    (!supersedingWal.roomId || supersedingWal.roomId === eventRoomId) &&
    (supersedingWal.roomSeq === undefined || supersedingWal.roomSeq <= nextSeq),
  );
  const progressSupersededAtSeq = Boolean(
    card &&
    runner.outboundProgress &&
    runner.outboundProgress.roomId === eventRoomId &&
    runner.outboundProgress.roomSeq <= nextSeq &&
    isPendingCardSupersededByOutboundProgress(runner, card),
  );
  const clearCard =
    preTransitionSuperseded ||
    foreignRoomCard ||
    walSupersededAtSeq ||
    progressSupersededAtSeq;

  const clearOutboundProgress = Boolean(
    dueTransition ||
    (clearCard &&
      runner.outboundProgress &&
      runner.outboundProgress.roomId === eventRoomId &&
      runner.outboundProgress.roomSeq <= nextSeq),
  );

  const wal = runner.pendingQuestionDelivery;
  let clearQuestionDelivery = false;
  if (clearCard && wal) {
    if (wal.roomId && wal.roomId !== eventRoomId) {
      clearQuestionDelivery = true;
    } else if (card && wal.decisionId === card.decisionId) {
      clearQuestionDelivery = true;
    } else if (!card && dueTransition) {
      clearQuestionDelivery = !isQuestionDeliveryProtectedForEvent(
        wal,
        eventRoomId,
        nextSeq,
        {
          currentDecisionId: dueTransition.decisionId,
          allowSelf: false,
          initialOutboundSynced: runner.initialOutboundSynced,
        },
      );
    }
  }

  return {
    clearCard,
    clearQuestionDelivery,
    clearOutboundProgress,
  };
}

/**
 * Checks whether an inbound card action targeting `decisionId` is blocked by
 * an unsettled newer transition, a newer same-room question WAL, or newer
 * card outbound progress, returning structured diagnostic fields when blocked.
 */
export function detectSupersededCardActionBlock(
  runner: OutboundRunnerState,
  externalId: string,
  decisionId: string,
):
  | {
      readonly eventName:
        | "channels.card_action_blocked_by_pending_transition"
        | "channels.card_action_blocked_by_newer_wal";
      readonly logFields: Record<string, unknown>;
    }
  | undefined {
  const pendingTransition = runner.pendingCardTransition;
  const blockedByTransition = Boolean(
    pendingTransition && pendingTransition.decisionId !== decisionId,
  );
  const supersedingWal = blockedByTransition
    ? undefined
    : findSupersedingQuestionWalForCard(runner, decisionId, runner.pendingCard);
  const supersededCurrentCard = Boolean(
    !blockedByTransition &&
    !supersedingWal &&
    runner.pendingCard?.decisionId === decisionId &&
    isPendingCardSuperseded(runner, runner.pendingCard),
  );
  if (!blockedByTransition && !supersedingWal && !supersededCurrentCard) {
    return undefined;
  }
  return {
    eventName: blockedByTransition
      ? "channels.card_action_blocked_by_pending_transition"
      : "channels.card_action_blocked_by_newer_wal",
    logFields: {
      binding_id: runner.bindingId,
      external_id: externalId,
      action_decision_id: decisionId,
      ...(blockedByTransition && pendingTransition
        ? {
            pending_transition_decision_id: pendingTransition.decisionId,
            pending_transition_seq: pendingTransition.roomSeq,
          }
        : supersedingWal
          ? {
              wal_decision_id: supersedingWal.decisionId,
              ...(supersedingWal.roomSeq !== undefined
                ? { wal_room_seq: supersedingWal.roomSeq }
                : {}),
            }
          : {}),
    },
  };
}

/**
 * Returns true when no unsettled pending-card transition or unpersisted
 * outbound card dispatch remains on `runner`.
 */
export function isRunnerOutboundCardSettled(
  runner: OutboundRunnerState,
): boolean {
  return (
    !runner.pendingCardTransition &&
    !(
      runner.outboundProgress &&
      runner.outboundProgress.cardSent &&
      !runner.outboundProgress.cardPersisted
    )
  );
}

/**
 * Returns true when a same-room `pendingQuestionDelivery` WAL exists whose
 * target step has not yet been durably reflected in `runner.pendingCard`.
 */
export function hasUncommittedQuestionDelivery(
  runner: OutboundRunnerState,
): boolean {
  const wal = runner.pendingQuestionDelivery;
  if (!wal) return false;
  if (wal.roomId && runner.roomId && wal.roomId !== runner.roomId) {
    return false;
  }
  const card = runner.pendingCard;
  if (
    card?.kind === "question" &&
    card.decisionId === wal.decisionId &&
    card.version === wal.version &&
    card.currentIndex >= wal.stepIndex
  ) {
    return false;
  }
  return true;
}

/**
 * Returns true when an uncommitted `sent_question` WAL carries its
 * authoritative `nextState` and can be replayed/committed without waiting for
 * the original triggering event to be redelivered.
 */
export function hasRecoverableSentQuestionWal(
  runner: OutboundRunnerState,
): boolean {
  const wal = runner.pendingQuestionDelivery;
  return Boolean(
    wal &&
    wal.phase === "sent_question" &&
    wal.cardSent &&
    wal.nextState !== undefined &&
    hasUncommittedQuestionDelivery(runner),
  );
}

/**
 * Returns true when a partially-sent `dispatching_question` WAL explicitly
 * recorded `resumePending: true` after a confirmed-not-sent failure (such as
 * HTTP 429 or pre-send 503 on a suffix chunk/card) and can automatically
 * resume sending ONLY the unsent remainder without Discord interaction replay.
 */
export function hasResumableDispatchingQuestionWal(
  runner: OutboundRunnerState,
): boolean {
  const wal = runner.pendingQuestionDelivery;
  return Boolean(
    wal &&
    wal.phase === "dispatching_question" &&
    !wal.cardSent &&
    !wal.ambiguousDelivery &&
    !wal.uncertainRestart &&
    !wal.confirmedNotSent &&
    wal.inFlightChunk === undefined &&
    wal.sentChunks >= 0 &&
    wal.resumePending === true &&
    wal.nextState !== undefined &&
    wal.nextPrompt !== undefined &&
    hasUncommittedQuestionDelivery(runner),
  );
}

/**
 * Returns true when a zero-send `dispatching_question` WAL was proven not sent
 * (`confirmedNotSent: true`) but its immediate DB cleanup failed transiently
 * and needs background CAS cleanup.
 */
export function hasPendingZeroSendWalCleanup(
  runner: OutboundRunnerState,
): boolean {
  const wal = runner.pendingQuestionDelivery;
  return Boolean(
    wal &&
    wal.phase === "dispatching_question" &&
    !wal.cardSent &&
    !wal.ambiguousDelivery &&
    wal.sentChunks === 0 &&
    wal.confirmedNotSent === true,
  );
}

export function hasRecoverableQuestionWal(
  runner: OutboundRunnerState,
): boolean {
  return (
    hasRecoverableSentQuestionWal(runner) ||
    hasResumableDispatchingQuestionWal(runner) ||
    hasPendingZeroSendWalCleanup(runner)
  );
}

/** Parses a persisted `active_card_ref` payload with any provider message ID shape. */
export function parseRunnerPersistedCardRef(raw: unknown) {
  return parseChannelPersistedCardRef(raw, parseAnyMessageId);
}

/**
 * Returns true when `runner.initialActiveCardRef` matches `probe` while
 * `runner.pendingCard` does NOT yet hold the matching hydrated card metadata
 * (e.g. ref-only Card C preserved by TeamHub CAS) and no newer same-room
 * transition, WAL, or card dispatch has provably superseded it.
 */
export function hasMatchingUnhydratedActiveCardRef(
  runner: OutboundRunnerState,
  probe: CardCallbackDeferralProbe,
): boolean {
  const currentCard = runner.pendingCard;
  if (
    currentCard &&
    channelCardDecisionTag(currentCard.decisionId) === probe.tag &&
    (currentCard.version > probe.version ||
      (currentCard.version === probe.version &&
        currentCard.kind === probe.kind &&
        (currentCard.kind !== "question" ||
          probe.stepIndex === undefined ||
          currentCard.currentIndex >= probe.stepIndex)))
  ) {
    return false;
  }
  const initialRef = parseChannelPersistedCardRef(
    runner.initialActiveCardRef,
    parseAnyMessageId,
  );
  if (!initialRef || !matchesChannelPersistedCardRefProbe(initialRef, probe)) {
    return false;
  }
  const progress = runner.outboundProgress;
  const progressRef =
    progress && progress.cardSent
      ? parseChannelPersistedCardRef(
          extractActiveCardRef(progress.cardStatePatch),
          parseAnyMessageId,
        )
      : undefined;
  const transition = runner.pendingCardTransition;
  const wal = runner.pendingQuestionDelivery;
  const transitionProvablySupersedesRef = Boolean(
    transition &&
    (!runner.roomId || transition.roomId === runner.roomId) &&
    transition.decisionId !== initialRef.decisionId &&
    transition.supersededCardId === initialRef.decisionId,
  );
  const walSupersedesRef = Boolean(
    wal &&
    (!runner.roomId || !wal.roomId || wal.roomId === runner.roomId) &&
    wal.decisionId !== initialRef.decisionId &&
    (wal.roomSeq === undefined || wal.roomSeq > runner.outboundSeq),
  );
  const progressSupersedesRef = Boolean(
    progressRef &&
    (!runner.roomId || progress?.roomId === runner.roomId) &&
    progressRef.decisionId !== initialRef.decisionId,
  );
  return !(
    transitionProvablySupersedesRef ||
    walSupersedesRef ||
    progressSupersedesRef
  );
}

/**
 * Builds the canonical deferral probe for an inbound card action, inferring
 * card kind and version from `initialActiveCardRef` / WAL / transition when
 * `runner.pendingCard` is not yet hydrated.
 */
export function buildCardActionDeferralProbe(
  runner: OutboundRunnerState,
  action: Pick<
    InboundCardAction,
    "decisionId" | "expectedVersion" | "stepIndex"
  >,
): CardCallbackDeferralProbe {
  const initialRef = parseChannelPersistedCardRef(
    runner.initialActiveCardRef,
    parseAnyMessageId,
  );
  const inferredKind: "approval" | "question" =
    action.stepIndex !== undefined
      ? "question"
      : initialRef?.decisionId === action.decisionId && initialRef.kind
        ? initialRef.kind
        : runner.pendingCardTransition?.decisionId === action.decisionId
          ? runner.pendingCardTransition.cardKind
          : runner.pendingQuestionDelivery?.decisionId === action.decisionId
            ? "question"
            : "approval";
  return {
    tag: channelCardDecisionTag(action.decisionId),
    decisionId: action.decisionId,
    kind: inferredKind,
    version: action.expectedVersion ?? initialRef?.version ?? 1,
    ...(action.stepIndex !== undefined ? { stepIndex: action.stepIndex } : {}),
  };
}

/**
 * Reports whether an inbound card callback targeting `probe` MUST be deferred
 * (never marked stale, never deleting inline buttons, never advancing offset)
 * because cold-start outbound replay, an unsettled card transition/dispatch,
 * an uncommitted question-step WAL, or an unhydrated ref-only `active_card_ref`
 * has not finished hydrating yet.
 */
export function shouldDeferRunnerCardCallback(
  runner: OutboundRunnerState,
  probe: CardCallbackDeferralProbe,
): boolean {
  const coldStartPending = runner.initialOutboundSynced !== true;
  const cardUnsettled = !isRunnerOutboundCardSettled(runner);
  const questionDeliveryUnsettled = hasUncommittedQuestionDelivery(runner);
  const matchingUnhydratedRef = hasMatchingUnhydratedActiveCardRef(
    runner,
    probe,
  );
  if (
    !coldStartPending &&
    !cardUnsettled &&
    !questionDeliveryUnsettled &&
    !matchingUnhydratedRef
  ) {
    return false;
  }

  // Never defer a callback targeting a card that is already provably
  // superseded (e.g. old Card A / C1 superseded by a newer transition, WAL,
  // or outbound card dispatch) or an older step/version of the active card.
  const currentCard = runner.pendingCard;
  let currentCardMatchesProbe = false;
  if (
    currentCard &&
    channelCardDecisionTag(currentCard.decisionId) === probe.tag
  ) {
    if (isPendingCardSuperseded(runner, currentCard)) {
      return false;
    }
    if (
      probe.version < currentCard.version ||
      (currentCard.kind === "question" &&
        probe.kind === "question" &&
        probe.version === currentCard.version &&
        probe.stepIndex !== undefined &&
        probe.stepIndex < currentCard.currentIndex)
    ) {
      return false;
    }
    currentCardMatchesProbe =
      currentCard.kind === probe.kind &&
      currentCard.version === probe.version &&
      (currentCard.kind !== "question" ||
        probe.stepIndex === undefined ||
        currentCard.currentIndex === probe.stepIndex);
  }

  const progress = runner.outboundProgress;
  if (progress && progress.cardSent && !progress.cardPersisted) {
    const progressRef = parseChannelPersistedCardRef(
      extractActiveCardRef(progress.cardStatePatch),
      parseAnyMessageId,
    );
    if (
      !progressRef ||
      matchesChannelPersistedCardRefProbe(progressRef, probe)
    ) {
      return true;
    }
  }

  const wal = runner.pendingQuestionDelivery;
  if (
    wal &&
    probe.kind === "question" &&
    channelCardDecisionTag(wal.decisionId) === probe.tag &&
    probe.version === wal.version &&
    (probe.stepIndex === undefined || probe.stepIndex <= wal.stepIndex)
  ) {
    const walReceipt = parseChannelPersistedCardRef(
      extractActiveCardRef(wal.sendPatch),
      parseAnyMessageId,
    );
    const walMessageId =
      walReceipt?.messageId ?? parseAnyMessageId(wal.sentMessageId);
    const matchesWalMessage =
      probe.stepIndex !== undefined && probe.stepIndex < wal.stepIndex
        ? true
        : walMessageId === undefined ||
          probe.messageId === undefined ||
          sameChannelMessageId(walMessageId, probe.messageId);
    if (matchesWalMessage) {
      return true;
    }
  }

  const transition = runner.pendingCardTransition;
  if (
    transition &&
    channelCardDecisionTag(transition.decisionId) === probe.tag &&
    transition.cardKind === probe.kind &&
    transition.version === probe.version &&
    (transition.cardKind !== "question" ||
      transition.stepIndex === undefined ||
      probe.stepIndex === undefined ||
      probe.stepIndex >= transition.stepIndex)
  ) {
    return true;
  }

  if (!currentCardMatchesProbe && matchingUnhydratedRef) {
    return true;
  }

  if (
    coldStartPending &&
    !currentCard &&
    !transition &&
    !wal &&
    Boolean(runner.roomId)
  ) {
    return true;
  }

  return false;
}

/**
 * Validates that an inbound card action matches `runner.pendingCard`, returning
 * `"deferred"` when cold-start outbound replay or ref-only hydration is still
 * pending, `"stale"` when genuinely mismatched, or `undefined` when ready to run.
 */
export function checkCardActionTargetState(
  runner: OutboundRunnerState,
  action: Pick<
    InboundCardAction,
    "decisionId" | "expectedVersion" | "stepIndex"
  >,
): "stale" | "deferred" | undefined {
  const card = runner.pendingCard;
  const matched =
    card !== undefined &&
    card.decisionId === action.decisionId &&
    (action.expectedVersion === undefined ||
      card.version === action.expectedVersion) &&
    (action.stepIndex === undefined ||
      (card.kind === "question" && card.currentIndex === action.stepIndex));
  if (matched) {
    return undefined;
  }
  const probe = buildCardActionDeferralProbe(runner, action);
  return shouldDeferRunnerCardCallback(runner, probe) ? "deferred" : "stale";
}

export function buildExpectedCardTarget(
  action: Pick<
    InboundCardAction,
    "decisionId" | "expectedVersion" | "stepIndex"
  >,
): ExpectedPendingCardTarget {
  return {
    decisionId: action.decisionId,
    ...(action.expectedVersion !== undefined
      ? { version: action.expectedVersion }
      : {}),
    ...(action.stepIndex !== undefined
      ? { cardKind: "question" as const, stepIndex: action.stepIndex }
      : {}),
  };
}

export function isTipEventCardPersisted(
  runner: OutboundRunnerState,
  eventRoomId: string,
  eventRoomSeq: number,
): boolean {
  return Boolean(
    runner.roomId === eventRoomId &&
    !runner.pendingCardTransition &&
    runner.outboundProgress?.roomId === eventRoomId &&
    runner.outboundProgress.roomSeq === eventRoomSeq &&
    runner.outboundProgress.cardSent &&
    runner.outboundProgress.cardPersisted,
  );
}

/**
 * Syncs a binding snapshot's active card / ref-only `active_card_ref` onto
 * `runner.adapter`, strictly clearing stale pending cards BEFORE preserving
 * authoritative ref-only `active_card_ref` (R15-P1-5).
 */
export function syncRunnerAdapterCardSnapshot(
  runner: OutboundRunnerState,
  adapterState: Record<string, unknown> | undefined,
  pendingCard: PendingCardState | undefined,
  initialActiveCardRef: Record<string, unknown> | undefined,
  options?: { readonly syncAdapterBeforePendingCard?: boolean },
): void {
  const pendingCardSuperseded = isPendingCardSuperseded(runner, pendingCard);
  const effectivePendingCard = pendingCardSuperseded ? undefined : pendingCard;
  if (effectivePendingCard) {
    if (options?.syncAdapterBeforePendingCard) {
      runner.adapter.syncAdapterCardState?.(adapterState);
    }
    runner.adapter.syncPendingCard?.(effectivePendingCard);
    return;
  }
  runner.adapter.syncPendingCard?.(undefined);
  const refDecisionId =
    typeof initialActiveCardRef?.decisionId === "string" &&
    initialActiveCardRef.decisionId.trim()
      ? initialActiveCardRef.decisionId.trim()
      : undefined;
  const refBelongsToSupersededCard = Boolean(
    pendingCardSuperseded &&
    pendingCard &&
    refDecisionId === pendingCard.decisionId,
  );
  if (initialActiveCardRef && !refBelongsToSupersededCard) {
    runner.adapter.syncAdapterCardState?.(adapterState);
  }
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
 * Evaluates and arms (or recovers from checkpoint) the local `pendingCard` and
 * Discord/Telegram `active_card_ref` state before persisting to TeamHub.
 * Prioritizes recovering an already-sent Card B over a proven-superseded old
 * Card A (even when `armedCardProgressKey` still matches B after same-process
 * `post_2xx_checkpoint` replay) while strictly protecting genuinely newer
 * Card C (full or ref-only) and advanced question steps (e.g. Q2).
 */
export function prepareLocalCardStepForPersist(params: {
  readonly runner: OutboundRunnerState;
  readonly eventRoomId: string;
  readonly roomSeq: number;
  readonly nextPendingCard: PendingCardState | undefined;
  readonly originalCardStatePatch: Record<string, unknown> | undefined;
  readonly cardPreviouslySent: boolean;
  readonly cardPreviouslyPersisted: boolean;
  readonly cardAlreadyAdvanced: boolean;
  readonly hasAdvancedQuestionWal: boolean;
  readonly resumeClosedCardTrailingMedia: boolean;
  readonly capturedSupersededCardId: string | undefined;
}): {
  readonly supersededPreCardDecisionId: string | undefined;
  readonly cardPersisted: boolean;
  readonly cardSuperseded: boolean;
} {
  const {
    runner,
    eventRoomId,
    roomSeq,
    nextPendingCard,
    originalCardStatePatch,
    cardPreviouslySent,
    cardPreviouslyPersisted,
    cardAlreadyAdvanced,
    hasAdvancedQuestionWal,
    resumeClosedCardTrailingMedia,
    capturedSupersededCardId,
  } = params;
  const cardArmedKey = nextPendingCard
    ? `${eventRoomId}:${String(roomSeq)}:${nextPendingCard.decisionId}:${String(nextPendingCard.version)}`
    : undefined;
  const supersededPreCardDecisionId = nextPendingCard
    ? resolveProvablySupersededOldCardId(
        runner,
        eventRoomId,
        roomSeq,
        nextPendingCard.decisionId,
        cardPreviouslyPersisted,
        capturedSupersededCardId,
      )
    : undefined;
  const localRefDecisionId =
    typeof runner.initialActiveCardRef?.decisionId === "string" &&
    runner.initialActiveCardRef.decisionId.trim()
      ? runner.initialActiveCardRef.decisionId.trim()
      : undefined;
  const localRefIsThirdPartyCard = Boolean(
    nextPendingCard &&
    localRefDecisionId &&
    localRefDecisionId !== nextPendingCard.decisionId &&
    localRefDecisionId !== supersededPreCardDecisionId,
  );
  const localCardIsSupersededPreCard = Boolean(
    !localRefIsThirdPartyCard &&
    supersededPreCardDecisionId &&
    (runner.pendingCard?.decisionId === supersededPreCardDecisionId ||
      (runner.pendingCard === undefined &&
        localRefDecisionId === supersededPreCardDecisionId)),
  );
  const cardPersisted =
    resumeClosedCardTrailingMedia ||
    (cardPreviouslyPersisted && !localCardIsSupersededPreCard) ||
    (cardAlreadyAdvanced && !cardPreviouslySent) ||
    (hasAdvancedQuestionWal &&
      !cardPreviouslySent &&
      runner.armedCardProgressKey !== cardArmedKey &&
      isSamePendingCardStep(runner.pendingCard, nextPendingCard));
  let cardSuperseded = cardAlreadyAdvanced || resumeClosedCardTrailingMedia;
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
    } else if (localCardIsSupersededPreCard) {
      const recoveredRef = extractActiveCardRef(originalCardStatePatch);
      runner.pendingCard = nextPendingCard;
      runner.initialActiveCardRef = undefined;
      if (recoveredRef) {
        syncRecoveredActiveCardRefToAdapter(
          runner,
          nextPendingCard,
          recoveredRef,
        );
      }
      runner.adapter.syncPendingCard?.(nextPendingCard);
      runner.armedCardProgressKey = cardArmedKey;
    } else if (runner.armedCardProgressKey === cardArmedKey) {
      if (!isSamePendingCardStep(runner.pendingCard, nextPendingCard)) {
        cardSuperseded = true;
      } else if (originalCardStatePatch) {
        syncRecoveredActiveCardRefToAdapter(
          runner,
          nextPendingCard,
          extractActiveCardRef(originalCardStatePatch),
        );
      }
    } else if (
      (runner.pendingCard === undefined && !localRefIsThirdPartyCard) ||
      isSamePendingCardStep(runner.pendingCard, nextPendingCard)
    ) {
      const recoveredRef = extractActiveCardRef(originalCardStatePatch);
      runner.pendingCard = nextPendingCard;
      if (recoveredRef) {
        syncRecoveredActiveCardRefToAdapter(
          runner,
          nextPendingCard,
          recoveredRef,
        );
      }
      runner.adapter.syncPendingCard?.(nextPendingCard);
      runner.armedCardProgressKey = cardArmedKey;
    } else {
      cardSuperseded = true;
    }
  }
  return { supersededPreCardDecisionId, cardPersisted, cardSuperseded };
}
