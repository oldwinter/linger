import type {
  PendingCardState,
  PendingQuestionCardState,
} from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import {
  applyCommittedRoomTransition,
  cardRefMatchesPendingCard,
  extractActiveCardRef,
  isRunnerActive,
  type OutboundEventProgress,
  type OutboundRunnerState,
} from "./outbound-delivery-helpers.js";
import {
  findSupersedingQuestionDeliveryWal,
  readPendingCardOriginMeta,
  type PendingQuestionDeliveryProgress,
  type QuestionDeliveryWalTarget,
} from "./pending-card-codec.js";
import {
  isPendingCardSupersededByOutboundProgress,
  resolveQuestionDeliveryTargetForRunner,
} from "./supervisor-room-state.js";
import type { ChannelsTeamHubClient } from "./teamhub-client.js";

export interface PendingCardReplyRunner extends OutboundRunnerState {
  ownerExternalId?: string | undefined;
  pendingQuestionDelivery: PendingQuestionDeliveryProgress | undefined;
}

export interface PendingCardReplyContext {
  readonly teamHub: ChannelsTeamHubClient;
  readonly logger: JsonLogger;
  readonly enforceOwnerMatch?: boolean;
  readonly rememberHandledCard: (externalId: string) => void;
  readonly sendNotice: (text: string) => Promise<void>;
  readonly setTypingBestEffort: (active: boolean) => void;
  readonly onBindingRevoked: (bindingId: string) => void;
}

export type QuestionWalRecoveryResult =
  | "noop"
  | "committed"
  | "closed"
  | "error";

export function resolveEffectiveSignal(
  runnerSignal: AbortSignal | undefined,
  callSignal: AbortSignal | undefined,
): AbortSignal | undefined {
  if (runnerSignal && callSignal && runnerSignal !== callSignal) {
    return AbortSignal.any([runnerSignal, callSignal]);
  }
  return callSignal ?? runnerSignal;
}

export function resolveMatchingOutboundProgressForCard(
  runner: PendingCardReplyRunner,
  card: PendingCardState,
): OutboundEventProgress | undefined {
  const progress = runner.outboundProgress;
  if (!progress) return undefined;
  const transitionMatches =
    runner.pendingCardTransition !== undefined &&
    runner.pendingCardTransition.decisionId === card.decisionId &&
    runner.pendingCardTransition.version === card.version &&
    runner.pendingCardTransition.roomId === progress.roomId &&
    runner.pendingCardTransition.roomSeq === progress.roomSeq;
  const armedKey = `${progress.roomId}:${String(progress.roomSeq)}:${card.decisionId}:${String(card.version)}`;
  if (transitionMatches || runner.armedCardProgressKey === armedKey) {
    return progress;
  }
  return undefined;
}

export function resolveCurrentCardRefPatch(
  runner: PendingCardReplyRunner,
  card: PendingCardState,
): Record<string, unknown> | undefined {
  const livePatch = runner.adapter.getPendingCardStatePatch?.(card);
  if (
    livePatch &&
    cardRefMatchesPendingCard(extractActiveCardRef(livePatch), card)
  ) {
    return livePatch;
  }
  const progressRef = extractActiveCardRef(
    runner.outboundProgress?.cardStatePatch,
  );
  if (progressRef && cardRefMatchesPendingCard(progressRef, card)) {
    return { active_card_ref: progressRef };
  }
  return undefined;
}

export function buildRoomCasFields(
  runner: OutboundRunnerState,
  targetRoomId: string | undefined,
): {
  readonly fields: {
    readonly outbound_room_id?: string;
    readonly expected_outbound_room_id?: string;
    readonly expected_outbound_room_epoch?: number;
  };
  readonly switchingRoom: boolean;
  readonly committedEpoch: number | undefined;
} {
  const expectedEpoch = runner.outboundRoomEpoch;
  if (!targetRoomId) {
    return {
      fields:
        expectedEpoch !== undefined
          ? { expected_outbound_room_epoch: expectedEpoch }
          : {},
      switchingRoom: false,
      committedEpoch: expectedEpoch,
    };
  }
  const currentPersisted = runner.persistedOutboundRoomId ?? "";
  const switchingRoom =
    currentPersisted !== targetRoomId &&
    (!runner.roomId || runner.roomId === targetRoomId);
  const casEpoch = switchingRoom ? (expectedEpoch ?? 0) : expectedEpoch;
  const committedEpoch =
    casEpoch !== undefined
      ? switchingRoom
        ? casEpoch + 1
        : casEpoch
      : undefined;
  return {
    fields: {
      outbound_room_id: targetRoomId,
      expected_outbound_room_id: switchingRoom
        ? currentPersisted
        : targetRoomId,
      ...(casEpoch !== undefined
        ? { expected_outbound_room_epoch: casEpoch }
        : {}),
    },
    switchingRoom,
    committedEpoch,
  };
}

export function isQuestionWalBlocked(
  runner: PendingCardReplyRunner,
  target: QuestionDeliveryWalTarget,
): boolean {
  return (
    findSupersedingQuestionDeliveryWal(runner.pendingQuestionDelivery, target, {
      initialOutboundSynced: runner.initialOutboundSynced,
    }) !== undefined
  );
}

export function canMutateOwnQuestionWal(
  runner: PendingCardReplyRunner,
  target: QuestionDeliveryWalTarget,
  allowUnset = false,
): boolean {
  if (isQuestionWalBlocked(runner, target)) return false;
  if (!runner.pendingQuestionDelivery) return allowUnset;
  return runner.pendingQuestionDelivery.decisionId === target.decisionId;
}

export function recordRoomCasSuccess(
  runner: OutboundRunnerState,
  targetRoomId: string | undefined,
  cas: {
    readonly switchingRoom: boolean;
    readonly committedEpoch: number | undefined;
  },
): void {
  if (!targetRoomId) return;
  if (cas.switchingRoom) {
    if (
      !applyCommittedRoomTransition(runner, targetRoomId, cas.committedEpoch)
    ) {
      return;
    }
  } else if (runner.persistedOutboundRoomId === undefined) {
    runner.persistedOutboundRoomId = targetRoomId;
  }
  if (cas.switchingRoom || !runner.roomId) {
    runner.roomId = targetRoomId;
  }
}

function isWalSupersededByNewerState(
  runner: PendingCardReplyRunner,
  wal: PendingQuestionDeliveryProgress,
  walRoomId: string | undefined,
): boolean {
  if (
    runner.pendingCardTransition &&
    runner.pendingCardTransition.decisionId !== wal.decisionId &&
    (!walRoomId || runner.pendingCardTransition.roomId === walRoomId)
  ) {
    if (
      wal.roomSeq === undefined ||
      runner.pendingCardTransition.roomSeq > wal.roomSeq
    ) {
      return true;
    }
  }
  const current = runner.pendingCard;
  if (current && current.decisionId !== wal.decisionId) {
    const currentOrigin = readPendingCardOriginMeta(current);
    if (
      wal.roomSeq === undefined &&
      currentOrigin.roomSeq !== undefined &&
      (!currentOrigin.roomId ||
        !walRoomId ||
        currentOrigin.roomId === walRoomId)
    ) {
      return true;
    }
    if (
      currentOrigin.roomSeq !== undefined &&
      wal.roomSeq !== undefined &&
      (!currentOrigin.roomId ||
        !walRoomId ||
        currentOrigin.roomId === walRoomId) &&
      currentOrigin.roomSeq > wal.roomSeq
    ) {
      return true;
    }
  }
  if (
    wal.nextState &&
    isPendingCardSupersededByOutboundProgress(runner, wal.nextState)
  ) {
    return true;
  }
  return false;
}

/**
 * Replays and durably commits an uncommitted `sent_question` WAL using its
 * pre-written authoritative `nextState` before subsequent interactions or
 * plain-text replies are evaluated. Prevents both deleting valid Q2 buttons
 * and mis-attributing new text replies to Q1 after a final-write failure or
 * crash recovery on push-based providers like Discord as well as Telegram.
 */
export async function reconcilePendingQuestionDeliveryCommit(
  runner: PendingCardReplyRunner,
  ctx: PendingCardReplyContext,
  extraAdapterStatePatch?: Record<string, unknown>,
  callSignal?: AbortSignal,
): Promise<QuestionWalRecoveryResult> {
  const wal = runner.pendingQuestionDelivery;
  if (
    !wal ||
    wal.phase !== "sent_question" ||
    !wal.cardSent ||
    !wal.nextState
  ) {
    return "noop";
  }
  if (wal.roomId && runner.roomId && wal.roomId !== runner.roomId) {
    return "noop";
  }
  const walRoomId = wal.roomId ?? runner.roomId;
  if (isWalSupersededByNewerState(runner, wal, walRoomId)) {
    return "noop";
  }
  const effectiveSignal = resolveEffectiveSignal(runner.signal, callSignal);
  if (
    effectiveSignal?.aborted ||
    !isRunnerActive(runner, runner.roomId ? walRoomId : undefined)
  ) {
    return "error";
  }
  if (
    runner.pendingCard?.kind === "question" &&
    runner.pendingCard.decisionId === wal.decisionId &&
    runner.pendingCard.version === wal.version &&
    runner.pendingCard.currentIndex >= wal.stepIndex
  ) {
    const clearCas = buildRoomCasFields(runner, walRoomId);
    const cleared = await ctx.teamHub.reportStatus(runner.bindingId, {
      ...clearCas.fields,
      adapter_state_patch: {
        ...extraAdapterStatePatch,
        pending_question_delivery: null,
      },
    });
    if (!cleared) return "error";
    recordRoomCasSuccess(runner, walRoomId, clearCas);
    if (runner.pendingQuestionDelivery === wal) {
      runner.pendingQuestionDelivery = undefined;
    }
    ctx.rememberHandledCard(wal.sourceExternalId);
    return "committed";
  }

  if (ctx.teamHub.checkDecisionOpen) {
    const openState = await ctx.teamHub.checkDecisionOpen(
      runner.bindingId,
      wal.decisionId,
      effectiveSignal,
    );
    if (openState === "error") {
      return "error";
    }
    if (openState === "closed") {
      if (
        effectiveSignal?.aborted ||
        !isRunnerActive(runner, runner.roomId ? walRoomId : undefined)
      ) {
        return "error";
      }
      if (runner.pendingQuestionDelivery !== wal) {
        return "noop";
      }
      const closeCas = buildRoomCasFields(runner, walRoomId);
      const closedSaved = await ctx.teamHub.reportStatus(runner.bindingId, {
        ...closeCas.fields,
        clear_pending_card: true,
        clear_pending_card_decision_id: wal.decisionId,
        adapter_state_patch: {
          ...extraAdapterStatePatch,
          active_card_ref: null,
          pending_question_delivery: null,
        },
      });
      if (!closedSaved) {
        return "error";
      }
      recordRoomCasSuccess(runner, walRoomId, closeCas);
      if (runner.pendingQuestionDelivery === wal) {
        runner.pendingQuestionDelivery = undefined;
      }
      if (runner.pendingCard?.decisionId === wal.decisionId) {
        runner.pendingCard = undefined;
        runner.adapter.syncPendingCard?.(undefined);
      }
      ctx.rememberHandledCard(wal.sourceExternalId);
      return "closed";
    }
  }

  if (
    effectiveSignal?.aborted ||
    !isRunnerActive(runner, runner.roomId ? walRoomId : undefined)
  ) {
    return "error";
  }
  if (runner.pendingQuestionDelivery !== wal) {
    if (
      runner.pendingCard?.kind === "question" &&
      runner.pendingCard.decisionId === wal.decisionId &&
      runner.pendingCard.version === wal.version &&
      runner.pendingCard.currentIndex >= wal.stepIndex
    ) {
      return "committed";
    }
    return "noop";
  }
  if (isWalSupersededByNewerState(runner, wal, walRoomId)) {
    return "noop";
  }

  const baseNext = wal.nextState;
  const committedNextState: PendingQuestionCardState = {
    ...baseNext,
    ...(wal.sentAtMs !== undefined && baseNext.promptedAtMs === undefined
      ? { promptedAtMs: wal.sentAtMs }
      : {}),
  };
  const liveRefPatch =
    extractActiveCardRef(wal.sendPatch) === undefined
      ? runner.adapter.getPendingCardStatePatch?.(committedNextState)
      : undefined;
  const mergedPatch: Record<string, unknown> = {
    ...extraAdapterStatePatch,
    ...wal.sendPatch,
    ...(liveRefPatch ?? {}),
    pending_question_delivery: null,
  };
  const commitCas = buildRoomCasFields(runner, walRoomId);
  const saved = await ctx.teamHub.reportStatus(runner.bindingId, {
    ...commitCas.fields,
    ...(commitCas.switchingRoom
      ? { outbound_room_seq: wal.roomSeq ?? runner.outboundSeq }
      : {}),
    pending_card: committedNextState as unknown as Record<string, unknown>,
    touch_inbound: true,
    adapter_state_patch: mergedPatch,
  });
  if (!saved) {
    return "error";
  }
  recordRoomCasSuccess(runner, walRoomId, commitCas);
  if (runner.pendingQuestionDelivery === wal) {
    runner.pendingQuestionDelivery = undefined;
  }

  const currentAfterCommit = runner.pendingCard;
  const canInstallNext =
    currentAfterCommit === undefined ||
    (currentAfterCommit.kind === "question" &&
      currentAfterCommit.decisionId === wal.decisionId &&
      currentAfterCommit.version === wal.version &&
      currentAfterCommit.currentIndex < wal.stepIndex) ||
    (currentAfterCommit.decisionId !== wal.decisionId &&
      findSupersedingQuestionDeliveryWal(
        wal,
        resolveQuestionDeliveryTargetForRunner(
          runner,
          currentAfterCommit.decisionId,
          currentAfterCommit,
        ),
        { initialOutboundSynced: runner.initialOutboundSynced },
      ) !== undefined);
  if (canInstallNext) {
    runner.pendingCard = committedNextState;
    runner.adapter.syncPendingCard?.(committedNextState);
  } else if (
    currentAfterCommit &&
    currentAfterCommit.decisionId !== wal.decisionId
  ) {
    const refPatch =
      runner.adapter.getPendingCardStatePatch?.(currentAfterCommit);
    await ctx.teamHub.reportStatus(runner.bindingId, {
      ...buildRoomCasFields(runner, runner.roomId).fields,
      pending_card: currentAfterCommit as unknown as Record<string, unknown>,
      ...(refPatch ? { adapter_state_patch: refPatch } : {}),
    });
  }
  ctx.rememberHandledCard(wal.sourceExternalId);
  return "committed";
}
