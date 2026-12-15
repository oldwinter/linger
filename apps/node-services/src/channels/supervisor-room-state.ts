import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import {
  parseOutboundEventProgress,
  sameRoomCasFields,
  type OutboundEventProgress,
  type OutboundRunnerState,
} from "./outbound-delivery.js";
import {
  isQuestionDeliveryProtectedForEvent,
  parsePendingCardTransition,
  parsePendingQuestionDeliveryProgress,
  resolveInitialBindingRoomState,
  serializePendingQuestionDeliveryProgress,
  type PendingCardTransition,
  type PendingQuestionDeliveryProgress,
} from "./pending-card-codec.js";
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
  const hydratedCardTransition =
    initialCardTransition &&
    initialCardTransition.roomId === initialRoomState.roomId &&
    initialCardTransition.roomSeq > initialRoomState.outboundSeq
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
  const questionDeliveryMatchesCardOrTransition = Boolean(
    rawQuestionDelivery &&
    questionDeliveryMatchesRoom &&
    !questionDeliveryAlreadyCommitted &&
    ((initialRoomState.pendingCard?.kind === "question" &&
      rawQuestionDelivery.decisionId ===
        initialRoomState.pendingCard.decisionId &&
      rawQuestionDelivery.version === initialRoomState.pendingCard.version) ||
      (hydratedCardTransition &&
        rawQuestionDelivery.decisionId === hydratedCardTransition.decisionId &&
        rawQuestionDelivery.version === hydratedCardTransition.version) ||
      (initialProgress &&
        initialProgress.roomId === initialRoomState.roomId &&
        initialProgress.roomSeq > initialRoomState.outboundSeq &&
        rawQuestionDelivery.roomSeq !== undefined &&
        rawQuestionDelivery.roomSeq === initialProgress.roomSeq) ||
      (rawQuestionDelivery.roomId === initialRoomState.roomId &&
        rawQuestionDelivery.roomSeq !== undefined &&
        rawQuestionDelivery.roomSeq > initialRoomState.outboundSeq) ||
      (!initialRoomState.pendingCard &&
        (rawQuestionDelivery.phase === "dispatching_question" ||
          (rawQuestionDelivery.phase === "sent_question" &&
            rawQuestionDelivery.roomId === initialRoomState.roomId)))),
  );
  const hydratedQuestionDelivery =
    rawQuestionDelivery && questionDeliveryMatchesCardOrTransition
      ? rawQuestionDelivery.phase === "dispatching_question" &&
        !rawQuestionDelivery.cardSent
        ? { ...rawQuestionDelivery, uncertainRestart: true }
        : rawQuestionDelivery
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
  };
}

/**
 * Returns true when an incoming reconcile binding snapshot is strictly older
 * than (or attempts to roll back) the runner's locally confirmed room/epoch
 * state and must be discarded.
 */
export function shouldIgnoreReconcileBindingSnapshot(
  runner: OutboundRunnerState,
  next: InternalIMChannelBinding,
): boolean {
  const incomingEpoch = next.outbound_room_epoch;
  const localEpoch = runner.outboundRoomEpoch;
  if (incomingEpoch === undefined || localEpoch === undefined) {
    return false;
  }
  if (incomingEpoch < localEpoch) {
    return true;
  }
  if (incomingEpoch === localEpoch) {
    const localPersistedRoom = runner.persistedOutboundRoomId?.trim() ?? "";
    const incomingPersistedRoom = next.outbound_room_id?.trim() ?? "";
    if (
      localPersistedRoom !== "" &&
      incomingPersistedRoom !== localPersistedRoom
    ) {
      return true;
    }
    const nextRoomId = next.another_me_room_id || next.outbound_room_id;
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
} {
  const previousPersistedRoom = runner.persistedOutboundRoomId;
  const isCrossRoomSwitch = Boolean(
    previousPersistedRoom && previousPersistedRoom !== targetRoomId,
  );
  const expectedPrevRoom = previousPersistedRoom ?? "";
  const expectedEpoch = runner.outboundRoomEpoch ?? 0;
  const committedEpoch =
    expectedPrevRoom !== targetRoomId ? expectedEpoch + 1 : expectedEpoch;
  const preserveProgress =
    runner.outboundProgress?.roomId === targetRoomId
      ? runner.outboundProgress
      : undefined;
  const preserveTransition =
    !clearStaleTransition &&
    runner.pendingCardTransition?.roomId === targetRoomId
      ? runner.pendingCardTransition
      : undefined;
  const preserveQuestionWal =
    runner.pendingQuestionDelivery?.roomId === targetRoomId
      ? runner.pendingQuestionDelivery
      : undefined;
  const switchPatch: Record<string, unknown> = {
    ...(isCrossRoomSwitch ? { active_card_ref: null } : {}),
    ...(preserveProgress
      ? { outbound_progress: preserveProgress }
      : isCrossRoomSwitch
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
      : isCrossRoomSwitch
        ? { pending_question_delivery: null }
        : {}),
  };
  return {
    expectedEpoch,
    committedEpoch,
    report: {
      expected_outbound_room_id: expectedPrevRoom,
      expected_outbound_room_epoch: expectedEpoch,
      outbound_room_id: targetRoomId,
      outbound_room_seq: nextSeq,
      ...(isCrossRoomSwitch || (!runner.pendingCard && clearStaleTransition)
        ? { clear_pending_card: true }
        : {}),
      ...(Object.keys(switchPatch).length > 0
        ? { adapter_state_patch: switchPatch }
        : {}),
    },
  };
}

/**
 * Builds a same-room watermark advance payload that also atomically clears any
 * stale pending_card_transition and pre-transition active card when requested,
 * while preserving any later card's Q2 WAL (`wal.roomSeq > nextSeq`).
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
} {
  const clearPreTransitionCard =
    clearTransition &&
    runner.pendingCard?.decisionId !== runner.pendingCardTransition?.decisionId;
  const clearPreTransitionQuestionDelivery =
    clearPreTransitionCard &&
    !isQuestionDeliveryProtectedForEvent(
      runner.pendingQuestionDelivery,
      eventRoomId,
      nextSeq,
      {
        allowSelf: true,
        initialOutboundSynced: runner.initialOutboundSynced,
      },
    );
  return {
    clearPreTransitionCard,
    clearPreTransitionQuestionDelivery,
    report: {
      ...sameRoomCasFields(runner, eventRoomId),
      outbound_room_seq: nextSeq,
      ...(clearPreTransitionCard ? { clear_pending_card: true } : {}),
      ...(clearTransition
        ? {
            adapter_state_patch: {
              pending_card_transition: null,
              ...(clearPreTransitionCard
                ? {
                    active_card_ref: null,
                    ...(clearPreTransitionQuestionDelivery
                      ? { pending_question_delivery: null }
                      : {}),
                    outbound_progress: null,
                  }
                : {}),
            },
          }
        : {}),
    },
  };
}
