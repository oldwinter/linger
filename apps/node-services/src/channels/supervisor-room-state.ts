import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import type {
  AdapterStatusUpdate,
  CardCallbackDeferralProbe,
  InboundCardAction,
} from "./adapter.js";
import {
  applyCommittedRoomTransition,
  extractActiveCardRef,
  parseOutboundEventProgress,
  sameRoomCasFields,
  type OutboundEventProgress,
  type OutboundRunnerState,
} from "./outbound-delivery-helpers.js";
import {
  findSupersedingQuestionDeliveryWal,
  isQuestionDeliveryProtectedForEvent,
  parsePendingCardState,
  parsePendingCardTransition,
  parsePendingQuestionDeliveryProgress,
  readPendingCardOriginMeta,
  resolveInitialBindingRoomState,
  serializePendingQuestionDeliveryProgress,
  type ExpectedPendingCardTarget,
  type PendingCardTransition,
  type PendingQuestionDeliveryProgress,
  type QuestionDeliveryWalTarget,
} from "./pending-card-codec.js";
import {
  channelCardDecisionTag,
  matchesChannelPersistedCardRefProbe,
  parseAnyMessageId,
  parseChannelPersistedCardRef,
  sameChannelMessageId,
} from "./card-ref.js";
import type {
  InternalIMChannelBinding,
  InternalIMChannelStatusReport,
} from "./teamhub-client.js";

export interface HydratedRunnerRoomState {
  readonly roomId: string | undefined;
  readonly outboundSeq: number;
  readonly pendingCard: PendingCardState | undefined;
  readonly outboundProgress: OutboundEventProgress | undefined;
  readonly pendingCardTransition: PendingCardTransition | undefined;
  readonly pendingQuestionDelivery: PendingQuestionDeliveryProgress | undefined;
  readonly initialActiveCardRef: Record<string, unknown> | undefined;
}

/**
 * Hydrates initial per-room outbound state and room-scoped WALs for a runner,
 * preserving WALs tagged with the active room even while DB outbound_room_id
 * has not yet committed a cross-room switch.
 */
export function hydrateInitialRunnerRoomState(
  binding: InternalIMChannelBinding,
): HydratedRunnerRoomState {
  const initialRoomState = resolveInitialBindingRoomState(binding);
  const initialProgress = parseOutboundEventProgress(
    binding.adapter_state?.outbound_progress,
  );
  const initialCardTransition = parsePendingCardTransition(
    binding.adapter_state?.pending_card_transition,
  );
  const switchedFromPersistedOutbound = Boolean(
    binding.another_me_room_id &&
    binding.outbound_room_id &&
    binding.another_me_room_id !== binding.outbound_room_id,
  );
  const pendingCardOrigin = readPendingCardOriginMeta(
    initialRoomState.pendingCard,
  );
  const hydratedCardTransition =
    initialCardTransition &&
    initialCardTransition.roomId === initialRoomState.roomId &&
    (initialCardTransition.roomSeq > initialRoomState.outboundSeq ||
      (initialCardTransition.roomSeq === initialRoomState.outboundSeq &&
        initialRoomState.pendingCard !== undefined &&
        initialRoomState.pendingCard.decisionId !==
          initialCardTransition.decisionId))
      ? initialCardTransition
      : undefined;
  const rawQuestionDelivery = parsePendingQuestionDeliveryProgress(
    binding.adapter_state?.pending_question_delivery,
  );
  const questionDeliveryMatchesRoom = rawQuestionDelivery?.roomId
    ? !initialRoomState.roomId ||
      rawQuestionDelivery.roomId === initialRoomState.roomId
    : !switchedFromPersistedOutbound;
  const questionDeliveryAlreadyCommitted = Boolean(
    rawQuestionDelivery &&
    initialRoomState.pendingCard?.kind === "question" &&
    initialRoomState.pendingCard.decisionId ===
      rawQuestionDelivery.decisionId &&
    initialRoomState.pendingCard.version === rawQuestionDelivery.version &&
    initialRoomState.pendingCard.currentIndex >= rawQuestionDelivery.stepIndex,
  );
  const pendingCardStrictlyNewerThanWal = Boolean(
    initialRoomState.pendingCard &&
    rawQuestionDelivery &&
    initialRoomState.pendingCard.decisionId !==
      rawQuestionDelivery.decisionId &&
    rawQuestionDelivery.roomSeq !== undefined &&
    pendingCardOrigin.roomSeq !== undefined &&
    (!pendingCardOrigin.roomId ||
      pendingCardOrigin.roomId === initialRoomState.roomId) &&
    pendingCardOrigin.roomSeq > rawQuestionDelivery.roomSeq,
  );
  const pendingCardStrictlyOlderThanWal = Boolean(
    initialRoomState.pendingCard &&
    rawQuestionDelivery &&
    initialRoomState.pendingCard.decisionId !==
      rawQuestionDelivery.decisionId &&
    rawQuestionDelivery.roomSeq !== undefined &&
    pendingCardOrigin.roomSeq !== undefined &&
    (!pendingCardOrigin.roomId ||
      pendingCardOrigin.roomId === initialRoomState.roomId) &&
    pendingCardOrigin.roomSeq < rawQuestionDelivery.roomSeq,
  );
  const hasUnpersistedMatchingProgress = Boolean(
    initialProgress &&
    rawQuestionDelivery &&
    initialProgress.roomId === initialRoomState.roomId &&
    rawQuestionDelivery.roomSeq !== undefined &&
    rawQuestionDelivery.roomSeq === initialProgress.roomSeq &&
    (initialProgress.roomSeq > initialRoomState.outboundSeq ||
      !initialProgress.cardPersisted),
  );
  const walAtOrAboveWatermark = Boolean(
    rawQuestionDelivery &&
    rawQuestionDelivery.roomId === initialRoomState.roomId &&
    rawQuestionDelivery.roomSeq !== undefined &&
    rawQuestionDelivery.roomSeq >= initialRoomState.outboundSeq,
  );
  // Cold-start WAL preservation invariant: never drop an equal-watermark
  // (`roomSeq === outboundSeq`) or unpersisted-card (`cardPersisted === false`)
  // question WAL while an earlier pending_card has not been cleared/replaced.
  const questionDeliveryMatchesCardOrTransition = Boolean(
    rawQuestionDelivery &&
    questionDeliveryMatchesRoom &&
    !questionDeliveryAlreadyCommitted &&
    !pendingCardStrictlyNewerThanWal &&
    ((initialRoomState.pendingCard?.kind === "question" &&
      rawQuestionDelivery.decisionId ===
        initialRoomState.pendingCard.decisionId &&
      rawQuestionDelivery.version === initialRoomState.pendingCard.version) ||
      (hydratedCardTransition &&
        rawQuestionDelivery.decisionId === hydratedCardTransition.decisionId &&
        rawQuestionDelivery.version === hydratedCardTransition.version) ||
      hasUnpersistedMatchingProgress ||
      walAtOrAboveWatermark ||
      pendingCardStrictlyOlderThanWal ||
      (!initialRoomState.pendingCard &&
        (rawQuestionDelivery.phase === "dispatching_question" ||
          (rawQuestionDelivery.phase === "sent_question" &&
            rawQuestionDelivery.roomId === initialRoomState.roomId)))),
  );
  const isResumableQuestionWal = Boolean(
    rawQuestionDelivery &&
    rawQuestionDelivery.phase === "dispatching_question" &&
    !rawQuestionDelivery.cardSent &&
    !rawQuestionDelivery.ambiguousDelivery &&
    rawQuestionDelivery.inFlightChunk === undefined &&
    rawQuestionDelivery.sentChunks >= 0 &&
    rawQuestionDelivery.resumePending === true &&
    rawQuestionDelivery.nextState !== undefined &&
    rawQuestionDelivery.nextPrompt !== undefined,
  );
  const hydratedQuestionDelivery =
    rawQuestionDelivery && questionDeliveryMatchesCardOrTransition
      ? rawQuestionDelivery.phase === "dispatching_question" &&
        !rawQuestionDelivery.cardSent &&
        !rawQuestionDelivery.ambiguousDelivery &&
        !isResumableQuestionWal
        ? { ...rawQuestionDelivery, uncertainRestart: true }
        : rawQuestionDelivery
      : undefined;

  const hydratedInitialActiveCardRef =
    !switchedFromPersistedOutbound &&
    parseChannelPersistedCardRef(
      binding.adapter_state?.active_card_ref,
      parseAnyMessageId,
    ) !== undefined
      ? (binding.adapter_state?.active_card_ref as Record<string, unknown>)
      : undefined;

  return {
    roomId: initialRoomState.roomId,
    outboundSeq: initialRoomState.outboundSeq,
    pendingCard: initialRoomState.pendingCard,
    outboundProgress:
      initialProgress && initialProgress.roomId === initialRoomState.roomId
        ? initialProgress
        : undefined,
    pendingCardTransition: hydratedCardTransition,
    pendingQuestionDelivery: hydratedQuestionDelivery,
    initialActiveCardRef: hydratedInitialActiveCardRef,
  };
}

export function normalizeRoomEpoch(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0
    ? raw
    : undefined;
}

export function hasConfirmedRoomEpoch(runner: OutboundRunnerState): boolean {
  return (
    runner.outboundRoomEpochConfirmed === true ||
    (typeof runner.outboundRoomEpoch === "number" &&
      Number.isSafeInteger(runner.outboundRoomEpoch) &&
      runner.outboundRoomEpoch > 0)
  );
}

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

  const progressRef = extractActiveCardRef(progress.cardStatePatch);
  if (
    progressRef &&
    typeof progressRef.decisionId === "string" &&
    progressRef.decisionId.trim() !== "" &&
    progressRef.decisionId !== card.decisionId
  ) {
    return true;
  }

  const cardArmedKey = `${progress.roomId}:${String(progress.roomSeq)}:${card.decisionId}:${String(card.version)}`;
  const progressMatchesCard =
    runner.armedCardProgressKey === cardArmedKey ||
    (runner.pendingCardTransition?.decisionId === card.decisionId &&
      runner.pendingCardTransition.roomId === progress.roomId &&
      runner.pendingCardTransition.roomSeq === progress.roomSeq) ||
    (cardOrigin.roomSeq !== undefined &&
      cardOrigin.roomSeq === progress.roomSeq) ||
    (progressRef !== undefined && progressRef.decisionId === card.decisionId) ||
    (runner.pendingQuestionDelivery?.decisionId === card.decisionId &&
      runner.pendingQuestionDelivery.roomSeq === progress.roomSeq);
  if (progressMatchesCard) {
    return false;
  }
  if (
    cardOrigin.roomSeq !== undefined &&
    progress.roomSeq > cardOrigin.roomSeq
  ) {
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
 * preserving any superseding card's own `pending_question_delivery` WAL).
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
  const cardStrictlyNewerThanDueTransition = Boolean(
    dueTransition &&
    card &&
    cardOrigin.roomSeq !== undefined &&
    (!cardOrigin.roomId || cardOrigin.roomId === eventRoomId) &&
    cardOrigin.roomSeq > dueTransition.roomSeq,
  );
  const preTransitionSuperseded = Boolean(
    dueTransition &&
    card?.decisionId !== dueTransition.decisionId &&
    !cardStrictlyNewerThanDueTransition,
  );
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

export interface ConfirmedBindingEpoch {
  readonly epoch: number;
  readonly persistedRoomId?: string;
  readonly strictEpochRequired?: boolean;
}

/**
 * Records a monotonic confirmed room epoch for `bindingId` inside a bounded
 * LRU map so subsequent reconcile snapshots with missing or lower epochs can
 * never roll back or replace the binding's confirmed room state.
 */
export function recordConfirmedBindingEpochEntry(
  store: Map<string, ConfirmedBindingEpoch>,
  bindingId: string,
  epoch: number | undefined,
  persistedRoomId: string | undefined,
  maxEntries: number,
  strictEpochRequired = true,
): void {
  const normalizedEpoch = normalizeRoomEpoch(epoch);
  if (normalizedEpoch === undefined) return;
  const prev = store.get(bindingId);
  if (prev && normalizedEpoch < prev.epoch) {
    return;
  }
  const incomingPersistedRoom = persistedRoomId?.trim() || undefined;
  const sameEpochAlreadyRecorded = Boolean(
    prev && normalizedEpoch === prev.epoch && prev.persistedRoomId,
  );
  if (
    sameEpochAlreadyRecorded &&
    (prev!.strictEpochRequired === true || !strictEpochRequired)
  ) {
    return;
  }
  const nextPersistedRoom = sameEpochAlreadyRecorded
    ? prev!.persistedRoomId
    : incomingPersistedRoom;
  const nextStrict = prev?.strictEpochRequired === true || strictEpochRequired;
  store.delete(bindingId);
  store.set(bindingId, {
    epoch: normalizedEpoch,
    ...(nextPersistedRoom ? { persistedRoomId: nextPersistedRoom } : {}),
    strictEpochRequired: nextStrict,
  });
  while (store.size > maxEntries) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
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
 * Snapshot Epoch Gate for bindings without an active in-memory runner (e.g.
 * after a crash/pause): rejects any epoch-less or lower-epoch snapshot once an
 * authoritative room epoch has been confirmed for the same `binding.id`.
 */
export function shouldIgnoreBindingSnapshotForConfirmedEpoch(
  confirmed: ConfirmedBindingEpoch | undefined,
  next: InternalIMChannelBinding,
): boolean {
  if (!confirmed) return false;
  const incomingEpoch = normalizeRoomEpoch(next.outbound_room_epoch);
  const localPersistedRoom = confirmed.persistedRoomId?.trim() ?? "";
  const incomingPersistedRoom = next.outbound_room_id?.trim() ?? "";
  if (incomingEpoch === undefined) {
    if (confirmed.strictEpochRequired !== false) {
      return true;
    }
    const incomingTargetRoom = next.another_me_room_id?.trim() ?? "";
    if (
      localPersistedRoom !== "" &&
      ((incomingPersistedRoom !== "" &&
        incomingPersistedRoom !== localPersistedRoom) ||
        (incomingTargetRoom !== "" &&
          incomingTargetRoom !== localPersistedRoom))
    ) {
      return true;
    }
    return false;
  }
  if (incomingEpoch < confirmed.epoch) {
    return true;
  }
  if (incomingEpoch === confirmed.epoch) {
    if (
      localPersistedRoom !== "" &&
      incomingPersistedRoom !== localPersistedRoom
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when an incoming reconcile binding snapshot is strictly older
 * than (or attempts to roll back) the runner's locally confirmed room/epoch
 * state and must be discarded.
 */
export function shouldIgnoreReconcileBindingSnapshot(
  runner: OutboundRunnerState,
  next: InternalIMChannelBinding,
  confirmed?: ConfirmedBindingEpoch,
): boolean {
  if (
    confirmed &&
    shouldIgnoreBindingSnapshotForConfirmedEpoch(confirmed, next)
  ) {
    return true;
  }
  const incomingEpoch = normalizeRoomEpoch(next.outbound_room_epoch);
  const localEpoch = normalizeRoomEpoch(runner.outboundRoomEpoch);
  const localPersistedRoom = runner.persistedOutboundRoomId?.trim() ?? "";
  const incomingPersistedRoom = next.outbound_room_id?.trim() ?? "";
  const nextRoomId = next.another_me_room_id || next.outbound_room_id;
  if (incomingEpoch === undefined) {
    // Once this runner has confirmed an authoritative room epoch (either
    // observed from TeamHub or committed via a room transition), has a
    // room-switch CAS in flight, or has already moved away from its persisted
    // room, never allow an epoch-less snapshot to roll back or mutate state.
    if (hasConfirmedRoomEpoch(runner)) {
      return true;
    }
    if (runner.inFlightRoomSwitchTarget !== undefined) {
      return true;
    }
    if (
      localPersistedRoom !== "" &&
      runner.roomId &&
      runner.roomId !== localPersistedRoom &&
      nextRoomId === localPersistedRoom
    ) {
      return true;
    }
    return false;
  }
  if (localEpoch === undefined) {
    return false;
  }
  if (incomingEpoch < localEpoch) {
    return true;
  }
  if (incomingEpoch === localEpoch) {
    if (
      localPersistedRoom !== "" &&
      incomingPersistedRoom !== localPersistedRoom
    ) {
      return true;
    }
    if (
      localPersistedRoom !== "" &&
      runner.roomId &&
      runner.roomId !== localPersistedRoom &&
      nextRoomId === localPersistedRoom
    ) {
      return true;
    }
  }
  return false;
}

export function buildStaleBindingSnapshotLogFields(
  bindingId: string,
  localEpoch: number | undefined,
  localRoomId: string | undefined,
  next: InternalIMChannelBinding,
): Record<string, unknown> {
  const incomingRoomId = next.another_me_room_id || next.outbound_room_id;
  return {
    binding_id: bindingId,
    ...(localEpoch !== undefined ? { local_epoch: localEpoch } : {}),
    ...(next.outbound_room_epoch !== undefined
      ? { incoming_epoch: next.outbound_room_epoch }
      : {}),
    ...(localRoomId ? { local_room_id: localRoomId } : {}),
    ...(incomingRoomId ? { incoming_room_id: incomingRoomId } : {}),
  };
}

/**
 * Resets all room-scoped outbound/card/WAL state on a runner when switching
 * to a different Channel Room.
 */
export function resetRunnerRoomState(
  runner: OutboundRunnerState,
  newRoomId: string,
): void {
  runner.roomId = newRoomId;
  runner.outboundSeq = 0;
  runner.outboundProgress = undefined;
  runner.armedCardProgressKey = undefined;
  runner.pendingCardTransition = undefined;
  runner.pendingQuestionDelivery = undefined;
  runner.initialActiveCardRef = undefined;
  runner.initialOutboundSynced = false;
  runner.pendingCard = undefined;
  runner.adapter.syncPendingCard?.(undefined);
}

/**
 * Merges a non-stale reconciled binding snapshot's room, epoch, watermark, and
 * room-scoped WAL state into an existing active runner.
 */
export function applyReconciledBindingRoomUpdate(
  runner: OutboundRunnerState,
  next: InternalIMChannelBinding,
  confirmed?: ConfirmedBindingEpoch,
): {
  readonly roomSwitched: boolean;
  readonly observedServerEpoch: boolean;
} {
  if (shouldIgnoreReconcileBindingSnapshot(runner, next, confirmed)) {
    return { roomSwitched: false, observedServerEpoch: false };
  }
  const nextRoomId = next.another_me_room_id || next.outbound_room_id;
  const roomSwitched =
    Boolean(nextRoomId && runner.roomId) && nextRoomId !== runner.roomId;
  const incomingEpoch = normalizeRoomEpoch(next.outbound_room_epoch);
  const snapshotEpochCurrent =
    incomingEpoch !== undefined
      ? runner.outboundRoomEpoch === undefined ||
        incomingEpoch >= runner.outboundRoomEpoch
      : !hasConfirmedRoomEpoch(runner) &&
        (runner.persistedOutboundRoomId === undefined ||
          next.outbound_room_id === runner.persistedOutboundRoomId ||
          roomSwitched);
  let observedServerEpoch = false;
  if (snapshotEpochCurrent) {
    runner.persistedOutboundRoomId = next.outbound_room_id;
    if (incomingEpoch !== undefined) {
      runner.outboundRoomEpoch = incomingEpoch;
      runner.outboundRoomEpochConfirmed = true;
      observedServerEpoch = true;
    }
  }
  if (roomSwitched) {
    const hasMatchingPersistedWatermark = next.outbound_room_id === nextRoomId;
    const nextTransition = parsePendingCardTransition(
      next.adapter_state?.pending_card_transition,
    );
    const nextQuestionWal = parsePendingQuestionDeliveryProgress(
      next.adapter_state?.pending_question_delivery,
    );
    const nextProgress = parseOutboundEventProgress(
      next.adapter_state?.outbound_progress,
    );
    runner.roomId = nextRoomId;
    runner.outboundSeq = hasMatchingPersistedWatermark
      ? next.outbound_room_seq
      : 0;
    runner.outboundProgress =
      nextProgress && nextProgress.roomId === nextRoomId
        ? nextProgress
        : undefined;
    runner.armedCardProgressKey = undefined;
    runner.pendingCardTransition =
      nextTransition && nextTransition.roomId === nextRoomId
        ? nextTransition
        : undefined;
    runner.pendingQuestionDelivery =
      nextQuestionWal && nextQuestionWal.roomId === nextRoomId
        ? nextQuestionWal
        : undefined;
    runner.initialActiveCardRef =
      hasMatchingPersistedWatermark &&
      parseChannelPersistedCardRef(
        next.adapter_state?.active_card_ref,
        parseAnyMessageId,
      ) !== undefined
        ? (next.adapter_state?.active_card_ref as Record<string, unknown>)
        : undefined;
    runner.initialOutboundSynced = false;
    runner.pendingCard = hasMatchingPersistedWatermark
      ? parsePendingCardState(next.pending_card)
      : undefined;
    const syncedCard = isPendingCardSuperseded(runner, runner.pendingCard)
      ? undefined
      : runner.pendingCard;
    if (syncedCard) {
      runner.adapter.syncAdapterCardState?.(next.adapter_state);
    }
    runner.adapter.syncPendingCard?.(syncedCard);
    runner.anotherMeActorId = next.another_me_actor_id;
    runner.humanActorId = next.human_actor_id;
    return { roomSwitched: true, observedServerEpoch };
  }
  if (
    snapshotEpochCurrent &&
    (!nextRoomId || next.outbound_room_id === nextRoomId) &&
    next.outbound_room_seq > runner.outboundSeq
  ) {
    runner.outboundSeq = next.outbound_room_seq;
  }
  runner.roomId = nextRoomId;
  runner.anotherMeActorId = next.another_me_actor_id;
  runner.humanActorId = next.human_actor_id;
  return { roomSwitched: false, observedServerEpoch };
}

/**
 * Applies the in-memory card/WAL/progress cleanup matching a committed
 * watermark advance or room-switch status report.
 */
export function applyCommittedWatermarkCleanup(
  runner: OutboundRunnerState,
  flags: {
    readonly clearTransition: boolean;
    readonly clearCard: boolean;
    readonly clearQuestionDelivery: boolean;
    readonly clearOutboundProgress: boolean;
  },
): void {
  if (flags.clearTransition) {
    runner.pendingCardTransition = undefined;
  }
  if (flags.clearOutboundProgress) {
    runner.outboundProgress = undefined;
    runner.armedCardProgressKey = undefined;
  }
  if (flags.clearQuestionDelivery) {
    runner.pendingQuestionDelivery = undefined;
  }
  if (flags.clearCard) {
    runner.pendingCard = undefined;
    runner.adapter.syncPendingCard?.(undefined);
  }
}

/**
 * Builds the mandatory dual-field CAS (`expected_outbound_room_id` +
 * `expected_outbound_room_epoch`) status payload used to confirm a room
 * transition before sending any new-room outbound events, along with the exact
 * monotonic `committedEpoch` for idempotent response application.
 */
export function buildRoomSwitchStatusReport(
  runner: OutboundRunnerState,
  targetRoomId: string,
  nextSeq: number,
  clearStaleTransition: boolean,
): {
  readonly report: InternalIMChannelStatusReport;
  readonly expectedEpoch: number;
  readonly committedEpoch: number;
  readonly clearSupersededCard: boolean;
  readonly clearSupersededQuestionDelivery: boolean;
  readonly clearSupersededOutboundProgress: boolean;
} {
  const previousPersistedRoom = runner.persistedOutboundRoomId;
  const isCrossRoomSwitch = Boolean(
    previousPersistedRoom && previousPersistedRoom !== targetRoomId,
  );
  const expectedPrevRoom = previousPersistedRoom ?? "";
  const expectedEpoch = runner.outboundRoomEpoch ?? 0;
  const committedEpoch =
    expectedPrevRoom !== targetRoomId ? expectedEpoch + 1 : expectedEpoch;
  const supersededClear = isCrossRoomSwitch
    ? {
        clearCard: true,
        clearQuestionDelivery: false,
        clearOutboundProgress: false,
      }
    : shouldClearSupersededPendingCardAtWatermark(
        runner,
        targetRoomId,
        nextSeq,
        clearStaleTransition,
      );
  const clearCardOnSwitch =
    isCrossRoomSwitch ||
    supersededClear.clearCard ||
    (!runner.pendingCard && clearStaleTransition);
  const preserveProgress =
    !supersededClear.clearOutboundProgress &&
    runner.outboundProgress?.roomId === targetRoomId
      ? runner.outboundProgress
      : undefined;
  const preserveTransition =
    !clearStaleTransition &&
    runner.pendingCardTransition?.roomId === targetRoomId
      ? runner.pendingCardTransition
      : undefined;
  const preserveQuestionWal =
    !supersededClear.clearQuestionDelivery &&
    runner.pendingQuestionDelivery?.roomId === targetRoomId
      ? runner.pendingQuestionDelivery
      : undefined;
  const switchPatch: Record<string, unknown> = {
    ...(clearCardOnSwitch ? { active_card_ref: null } : {}),
    ...(preserveProgress
      ? { outbound_progress: preserveProgress }
      : isCrossRoomSwitch || supersededClear.clearOutboundProgress
        ? { outbound_progress: null }
        : {}),
    ...(preserveTransition
      ? { pending_card_transition: preserveTransition }
      : isCrossRoomSwitch || clearStaleTransition
        ? { pending_card_transition: null }
        : {}),
    ...(preserveQuestionWal
      ? {
          pending_question_delivery:
            serializePendingQuestionDeliveryProgress(preserveQuestionWal),
        }
      : isCrossRoomSwitch || supersededClear.clearQuestionDelivery
        ? { pending_question_delivery: null }
        : {}),
  };
  return {
    expectedEpoch,
    committedEpoch,
    clearSupersededCard: supersededClear.clearCard && !isCrossRoomSwitch,
    clearSupersededQuestionDelivery: supersededClear.clearQuestionDelivery,
    clearSupersededOutboundProgress: supersededClear.clearOutboundProgress,
    report: {
      expected_outbound_room_id: expectedPrevRoom,
      expected_outbound_room_epoch: expectedEpoch,
      outbound_room_id: targetRoomId,
      outbound_room_seq: nextSeq,
      ...(clearCardOnSwitch ? { clear_pending_card: true } : {}),
      ...(Object.keys(switchPatch).length > 0
        ? { adapter_state_patch: switchPatch }
        : {}),
    },
  };
}

/**
 * Builds a same-room watermark advance payload that atomically clears any
 * stale pending_card_transition and any superseded earlier pending card
 * (including one superseded by a higher-seq question WAL or card progress)
 * while preserving the superseding card's own WAL.
 */
export function buildWatermarkAdvanceReport(
  runner: OutboundRunnerState,
  eventRoomId: string,
  nextSeq: number,
  clearTransition: boolean,
): {
  readonly report: InternalIMChannelStatusReport;
  readonly clearPreTransitionCard: boolean;
  readonly clearPreTransitionQuestionDelivery: boolean;
  readonly clearOutboundProgress: boolean;
} {
  const superseded = shouldClearSupersededPendingCardAtWatermark(
    runner,
    eventRoomId,
    nextSeq,
    clearTransition,
  );
  const clearPreTransitionCard = superseded.clearCard;
  const clearPreTransitionQuestionDelivery = superseded.clearQuestionDelivery;
  const clearOutboundProgress = superseded.clearOutboundProgress;
  const patch: Record<string, unknown> = {
    ...(clearTransition ? { pending_card_transition: null } : {}),
    ...(clearPreTransitionCard ? { active_card_ref: null } : {}),
    ...(clearPreTransitionQuestionDelivery
      ? { pending_question_delivery: null }
      : {}),
    ...(clearOutboundProgress ? { outbound_progress: null } : {}),
  };
  return {
    clearPreTransitionCard,
    clearPreTransitionQuestionDelivery,
    clearOutboundProgress,
    report: {
      ...sameRoomCasFields(runner, eventRoomId),
      outbound_room_seq: nextSeq,
      ...(clearPreTransitionCard ? { clear_pending_card: true } : {}),
      ...(Object.keys(patch).length > 0 ? { adapter_state_patch: patch } : {}),
    },
  };
}

/**
 * Computes the trailing watermark target and whether a due transition or
 * superseded pending card must be cleared at `latestRoomSeq`.
 */
export function resolveTrailingWatermarkCleanup(
  runner: OutboundRunnerState,
  eventRoomId: string,
  latestRoomSeq: number,
): {
  readonly nextSeq: number;
  readonly clearTransition: boolean;
  readonly clearSupersededCard: boolean;
} {
  const nextSeq = Math.max(latestRoomSeq, runner.outboundSeq);
  const clearTransition = Boolean(
    runner.pendingCardTransition &&
    runner.pendingCardTransition.roomId === eventRoomId &&
    nextSeq >= runner.pendingCardTransition.roomSeq,
  );
  const clearSupersededCard = shouldClearSupersededPendingCardAtWatermark(
    runner,
    eventRoomId,
    nextSeq,
    clearTransition,
  ).clearCard;
  return { nextSeq, clearTransition, clearSupersededCard };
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

/**
 * Reports whether an inbound card callback targeting `probe` MUST be deferred
 * (never marked stale, never deleting inline buttons, never advancing offset)
 * because cold-start outbound replay or an unsettled card transition/dispatch
 * or uncommitted question-step WAL has not finished committing yet.
 */
export function shouldDeferRunnerCardCallback(
  runner: OutboundRunnerState,
  probe: CardCallbackDeferralProbe,
): boolean {
  const coldStartPending = runner.initialOutboundSynced !== true;
  const cardUnsettled = !isRunnerOutboundCardSettled(runner);
  const questionDeliveryUnsettled = hasUncommittedQuestionDelivery(runner);
  if (!coldStartPending && !cardUnsettled && !questionDeliveryUnsettled) {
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

  const initialRef = parseChannelPersistedCardRef(
    runner.initialActiveCardRef,
    parseAnyMessageId,
  );
  if (
    coldStartPending &&
    !currentCardMatchesProbe &&
    initialRef &&
    matchesChannelPersistedCardRefProbe(initialRef, probe)
  ) {
    const progressRef =
      progress && progress.cardSent
        ? parseChannelPersistedCardRef(
            extractActiveCardRef(progress.cardStatePatch),
            parseAnyMessageId,
          )
        : undefined;
    const superseded = Boolean(
      (transition && transition.decisionId !== initialRef.decisionId) ||
      (wal && wal.decisionId !== initialRef.decisionId) ||
      (progressRef && progressRef.decisionId !== initialRef.decisionId),
    );
    if (!superseded) {
      return true;
    }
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
 * `"deferred"` when cold-start outbound replay is still hydrating the target
 * card, `"stale"` when genuinely mismatched, or `undefined` when ready to run.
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
  const inferredKind: "approval" | "question" =
    action.stepIndex !== undefined
      ? "question"
      : runner.pendingCardTransition?.decisionId === action.decisionId
        ? runner.pendingCardTransition.cardKind
        : runner.pendingQuestionDelivery?.decisionId === action.decisionId
          ? "question"
          : "approval";
  const probe: CardCallbackDeferralProbe = {
    tag: channelCardDecisionTag(action.decisionId),
    decisionId: action.decisionId,
    kind: inferredKind,
    version: action.expectedVersion ?? 1,
    ...(action.stepIndex !== undefined ? { stepIndex: action.stepIndex } : {}),
  };
  return shouldDeferRunnerCardCallback(runner, probe) ? "deferred" : "stale";
}

/**
 * Monotonically records a server-committed room switch `(targetRoomId,
 * committedEpoch)` into both the runner and the global confirmed-epoch cache
 * BEFORE checking whether `runner.roomId` still matches `targetRoomId`.
 */
export function recordCommittedRoomSwitchOnRunner(
  runner: OutboundRunnerState & { strictEpochRequired: boolean },
  confirmedStore: Map<string, ConfirmedBindingEpoch>,
  params: {
    readonly targetRoomId: string;
    readonly previousPersistedRoom: string;
    readonly committedEpoch: number;
    readonly isRevoked: boolean;
    readonly maxEntries: number;
  },
): boolean {
  const transitioned = applyCommittedRoomTransition(
    runner,
    params.targetRoomId,
    params.committedEpoch,
  );
  const strictRequired =
    runner.strictEpochRequired ||
    (params.previousPersistedRoom !== "" &&
      params.previousPersistedRoom !== params.targetRoomId);
  if (transitioned && strictRequired) {
    runner.strictEpochRequired = true;
  }
  if (!params.isRevoked) {
    recordConfirmedBindingEpochEntry(
      confirmedStore,
      runner.bindingId,
      params.committedEpoch,
      params.targetRoomId,
      params.maxEntries,
      strictRequired,
    );
  }
  return transitioned;
}

export function buildAdapterStatusReport(
  update: AdapterStatusUpdate,
): InternalIMChannelStatusReport {
  if (update.preserveRuntimeStatus) {
    return {
      ...(update.adapterStatePatch
        ? { adapter_state_patch: update.adapterStatePatch }
        : {}),
    };
  }
  return {
    runtime_status: update.runtimeStatus,
    ...(update.errorCode === null
      ? { clear_error_code: true }
      : update.errorCode !== undefined
        ? { runtime_error_code: update.errorCode }
        : {}),
    ...(update.cooldownUntil === null
      ? { clear_cooldown: true }
      : update.cooldownUntil !== undefined
        ? { cooldown_until: update.cooldownUntil }
        : {}),
    ...(update.conditionalRuntimeClear
      ? { conditional_runtime_clear: true }
      : {}),
    ...(update.expectedRuntimeStatus
      ? { expected_runtime_status: update.expectedRuntimeStatus }
      : {}),
    ...(update.expectedRuntimeErrorCode !== undefined
      ? { expected_runtime_error_code: update.expectedRuntimeErrorCode }
      : {}),
    ...(update.expectedCooldownUntil
      ? { expected_cooldown_until: update.expectedCooldownUntil }
      : {}),
    ...(update.expectedCooldownAbsent
      ? { expected_cooldown_absent: true }
      : {}),
    ...(update.adapterStatePatch
      ? { adapter_state_patch: update.adapterStatePatch }
      : {}),
  };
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

export function rememberBoundedSetEntry(
  set: Set<string>,
  entry: string,
  maxEntries: number,
): void {
  set.delete(entry);
  set.add(entry);
  while (set.size > maxEntries) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}
