import {
  channelText,
  type PendingCardState,
  type PendingQuestionCardState,
} from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import {
  applyCommittedRoomTransition,
  captureOutboundRateLimitSnapshot,
  cardRefMatchesPendingCard,
  commitConditionalRateLimitClear,
  extractActiveCardRef,
  isAbortedSendOutcome,
  isAmbiguousDeliveryOutcome,
  isConfirmedNotSentOutcome,
  isPermanentSendRejection,
  isRunnerActive,
  recordRunnerSendFailureRateLimitState,
  resolveConditionalRateLimitClearFields,
  sendCardWithRetry,
  sendTextWithRetry,
  verifyRunnerAuthorized,
  type OutboundEventProgress,
  type OutboundRunnerState,
  type OutboundSendAuth,
} from "./outbound-delivery-helpers.js";
import {
  findSupersedingQuestionDeliveryWal,
  readPendingCardOriginMeta,
  serializePendingQuestionDeliveryProgress,
  type PendingQuestionDeliveryProgress,
  type QuestionDeliveryWalTarget,
} from "./pending-card-codec.js";
import {
  isPendingCardSupersededByOutboundProgress,
  resolveQuestionDeliveryTargetForRunner,
} from "./supervisor-room-state.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelStatusReport,
  StatusReportOutcome,
} from "./teamhub-client.js";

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
  readonly scheduleRetry?: (delayMs: number) => void;
  readonly onBindingRevoked: (bindingId: string) => void;
}

export type QuestionWalRecoveryResult =
  | "noop"
  | "committed"
  | "closed"
  | "deferred"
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

export function buildQuestionWalCasFields(
  wal: Pick<
    PendingQuestionDeliveryProgress,
    "decisionId" | "sourceExternalId" | "stepIndex"
  >,
): {
  readonly expected_question_wal_decision_id: string;
  readonly expected_question_wal_source_external_id: string;
  readonly expected_question_wal_step_index: number;
} {
  return {
    expected_question_wal_decision_id: wal.decisionId,
    expected_question_wal_source_external_id: wal.sourceExternalId,
    expected_question_wal_step_index: wal.stepIndex,
  };
}

export function isOwnQuestionWalActive(
  runner: PendingCardReplyRunner,
  wal: Pick<
    PendingQuestionDeliveryProgress,
    "decisionId" | "sourceExternalId" | "stepIndex"
  >,
): boolean {
  const cur = runner.pendingQuestionDelivery;
  return Boolean(
    cur &&
    cur.decisionId === wal.decisionId &&
    cur.sourceExternalId === wal.sourceExternalId &&
    cur.stepIndex === wal.stepIndex,
  );
}

export async function reportQuestionWalStatus(
  teamHub: ChannelsTeamHubClient,
  bindingId: string,
  report: InternalIMChannelStatusReport,
): Promise<StatusReportOutcome> {
  if (teamHub.reportStatusDetailed) {
    return teamHub.reportStatusDetailed(bindingId, report);
  }
  const ok = await teamHub.reportStatus(bindingId, report);
  return ok ? { ok: true } : { ok: false, reason: "uncertain", status: 0 };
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
    const clearRes = await reportQuestionWalStatus(
      ctx.teamHub,
      runner.bindingId,
      {
        ...clearCas.fields,
        ...buildQuestionWalCasFields(wal),
        adapter_state_patch: {
          ...extraAdapterStatePatch,
          pending_question_delivery: null,
        },
      },
    );
    if (!clearRes.ok) {
      return clearRes.reason === "conflict" ? "noop" : "error";
    }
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
      if (!isOwnQuestionWalActive(runner, wal)) {
        return "noop";
      }
      const closeCas = buildRoomCasFields(runner, walRoomId);
      const closedRes = await reportQuestionWalStatus(
        ctx.teamHub,
        runner.bindingId,
        {
          ...closeCas.fields,
          ...buildQuestionWalCasFields(wal),
          clear_pending_card: true,
          clear_pending_card_decision_id: wal.decisionId,
          adapter_state_patch: {
            ...extraAdapterStatePatch,
            active_card_ref: null,
            pending_question_delivery: null,
          },
        },
      );
      if (!closedRes.ok) {
        return closedRes.reason === "conflict" ? "noop" : "error";
      }
      recordRoomCasSuccess(runner, walRoomId, closeCas);
      if (isOwnQuestionWalActive(runner, wal)) {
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
  if (!isOwnQuestionWalActive(runner, wal)) {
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
  const commitRes = await reportQuestionWalStatus(
    ctx.teamHub,
    runner.bindingId,
    {
      ...commitCas.fields,
      ...buildQuestionWalCasFields(wal),
      ...(commitCas.switchingRoom
        ? { outbound_room_seq: wal.roomSeq ?? runner.outboundSeq }
        : {}),
      pending_card: committedNextState as unknown as Record<string, unknown>,
      touch_inbound: true,
      adapter_state_patch: mergedPatch,
    },
  );
  if (!commitRes.ok) {
    return commitRes.reason === "conflict" ? "noop" : "error";
  }
  recordRoomCasSuccess(runner, walRoomId, commitCas);
  if (isOwnQuestionWalActive(runner, wal)) {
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
  }
  ctx.rememberHandledCard(wal.sourceExternalId);
  return "committed";
}

function isRunnerLocallyAliveForWalWrite(
  runner: PendingCardReplyRunner,
  walRoomId: string | undefined,
): boolean {
  if (runner.signal?.aborted) return false;
  if (runner.isActive && !runner.isActive()) return false;
  if (walRoomId && runner.roomId && runner.roomId !== walRoomId) return false;
  return true;
}

function isLocallyAliveForWalWrite(
  runner: PendingCardReplyRunner,
  walRoomId: string | undefined,
  effectiveSignal: AbortSignal | undefined,
): boolean {
  if (effectiveSignal?.aborted) return false;
  return isRunnerLocallyAliveForWalWrite(runner, walRoomId);
}

/**
 * CAS-clears a zero-send `dispatching_question` WAL when delivery failed with
 * a confirmed-not-sent outcome before any physical chunk was dispatched (for
 * example, `verifyBindingActive` returning HTTP 503 right after WAL write).
 * If DB cleanup fails transiently, marks `confirmedNotSent: true` in memory
 * and schedules background cleanup so subsequent user clicks are never wedged.
 */
export async function clearZeroSendDispatchingQuestionWal(
  runner: PendingCardReplyRunner,
  ctx: PendingCardReplyContext,
  qProgress: PendingQuestionDeliveryProgress,
  walTarget: QuestionDeliveryWalTarget,
  questionRoomId: string | undefined,
): Promise<boolean> {
  if (
    qProgress.sentChunks !== 0 ||
    qProgress.cardSent ||
    !isOwnQuestionWalActive(runner, qProgress) ||
    !canMutateOwnQuestionWal(runner, walTarget)
  ) {
    return false;
  }
  const locallyAlive = isRunnerLocallyAliveForWalWrite(runner, questionRoomId);
  let cleared = false;
  let conflicted = false;
  if (locallyAlive) {
    const clearCas = buildRoomCasFields(runner, questionRoomId);
    const clearRes = await reportQuestionWalStatus(
      ctx.teamHub,
      runner.bindingId,
      {
        ...clearCas.fields,
        ...buildQuestionWalCasFields(qProgress),
        adapter_state_patch: { pending_question_delivery: null },
      },
    );
    cleared = clearRes.ok;
    conflicted = !clearRes.ok && clearRes.reason === "conflict";
    if (cleared) {
      recordRoomCasSuccess(runner, questionRoomId, clearCas);
    }
  }
  if (
    !conflicted &&
    isOwnQuestionWalActive(runner, qProgress) &&
    canMutateOwnQuestionWal(runner, walTarget)
  ) {
    if (cleared) {
      runner.pendingQuestionDelivery = undefined;
    } else if (locallyAlive) {
      runner.pendingQuestionDelivery = {
        ...qProgress,
        confirmedNotSent: true,
      };
      ctx.scheduleRetry?.(500);
    }
  }
  return cleared;
}

/**
 * Marks a partially-sent `dispatching_question` WAL (`sentChunks > 0`) as
 * `resumePending: true` (with `inFlightChunk` cleared) when a subsequent
 * chunk/card fails with a confirmed-not-sent abort (e.g., transient `/active`
 * 503 between chunks) while the runner itself is still locally active, then
 * schedules background resume so only the remaining suffix chunks/card are
 * delivered.
 */
export async function markResumableQuestionWalOnAbort(
  runner: PendingCardReplyRunner,
  ctx: PendingCardReplyContext,
  qProgress: PendingQuestionDeliveryProgress,
  walTarget: QuestionDeliveryWalTarget,
  questionRoomId: string | undefined,
  sendPatch: Record<string, unknown> | undefined,
): Promise<boolean> {
  if (
    qProgress.sentChunks <= 0 ||
    qProgress.cardSent ||
    qProgress.nextState === undefined ||
    qProgress.nextPrompt === undefined ||
    !isOwnQuestionWalActive(runner, qProgress) ||
    !canMutateOwnQuestionWal(runner, walTarget) ||
    !isRunnerLocallyAliveForWalWrite(runner, questionRoomId)
  ) {
    return false;
  }
  const { inFlightChunk: _clearedInFlight, ...baseProgress } = qProgress;
  const resumableWal: PendingQuestionDeliveryProgress = {
    ...baseProgress,
    resumePending: true,
    ...(sendPatch ? { sendPatch } : {}),
  };
  const walCas = buildRoomCasFields(runner, questionRoomId);
  const saveRes = await reportQuestionWalStatus(ctx.teamHub, runner.bindingId, {
    ...walCas.fields,
    ...buildQuestionWalCasFields(qProgress),
    adapter_state_patch: {
      pending_question_delivery:
        serializePendingQuestionDeliveryProgress(resumableWal),
    },
  });
  if (!saveRes.ok && saveRes.reason === "conflict") {
    return false;
  }
  if (saveRes.ok) {
    recordRoomCasSuccess(runner, questionRoomId, walCas);
  }
  if (isOwnQuestionWalActive(runner, qProgress)) {
    runner.pendingQuestionDelivery = resumableWal;
    ctx.scheduleRetry?.(1_000);
  }
  return saveRes.ok;
}

export type QuestionChunkTransitionResult =
  | { readonly status: "ok"; readonly wal: PendingQuestionDeliveryProgress }
  | { readonly status: "deferred" }
  | { readonly status: "conflict" };

/**
 * Phase A of the per-chunk two-phase checkpoint: immediately after chunk `k`
 * receives an authoritative 2xx confirmation while remaining chunks/card are
 * still unsent, durably persists a clean resumable checkpoint (`sentChunks = k + 1`,
 * `inFlightChunk = undefined`, `resumePending = true`) under atomic WAL-identity CAS.
 */
export async function persistQuestionChunkProgress(
  runner: PendingCardReplyRunner,
  ctx: PendingCardReplyContext,
  qProgress: PendingQuestionDeliveryProgress,
  walTarget: QuestionDeliveryWalTarget,
  questionRoomId: string | undefined,
  effectiveSignal?: AbortSignal,
): Promise<QuestionChunkTransitionResult> {
  if (
    !isOwnQuestionWalActive(runner, qProgress) ||
    !canMutateOwnQuestionWal(runner, walTarget)
  ) {
    return { status: "conflict" };
  }
  if (!isRunnerLocallyAliveForWalWrite(runner, questionRoomId)) {
    return { status: "deferred" };
  }
  const { inFlightChunk: _clearedInFlight, ...baseProgress } = qProgress;
  const canMarkResumable =
    baseProgress.sentChunks > 0 &&
    !baseProgress.cardSent &&
    baseProgress.nextState !== undefined &&
    baseProgress.nextPrompt !== undefined;
  const checkpointWal: PendingQuestionDeliveryProgress = canMarkResumable
    ? { ...baseProgress, resumePending: true }
    : baseProgress;
  const callerAborted = Boolean(effectiveSignal?.aborted);
  const progressCas = buildRoomCasFields(runner, questionRoomId);
  const saveRes = await reportQuestionWalStatus(ctx.teamHub, runner.bindingId, {
    ...progressCas.fields,
    ...buildQuestionWalCasFields(qProgress),
    adapter_state_patch: {
      pending_question_delivery:
        serializePendingQuestionDeliveryProgress(checkpointWal),
    },
  });
  if (!saveRes.ok) {
    if (saveRes.reason === "conflict") {
      return { status: "conflict" };
    }
    if (canMarkResumable && isOwnQuestionWalActive(runner, qProgress)) {
      runner.pendingQuestionDelivery = checkpointWal;
      ctx.scheduleRetry?.(500);
    }
    return { status: "deferred" };
  }
  recordRoomCasSuccess(runner, questionRoomId, progressCas);
  if (!isOwnQuestionWalActive(runner, qProgress)) {
    return { status: "conflict" };
  }
  runner.pendingQuestionDelivery = checkpointWal;
  if (callerAborted && checkpointWal.resumePending) {
    ctx.scheduleRetry?.(500);
    return { status: "deferred" };
  }
  return { status: "ok", wal: checkpointWal };
}

/**
 * Phase B of the per-chunk two-phase checkpoint: right BEFORE sending the next
 * unsent chunk or final card `nextChunkIndex`, transitions the WAL via atomic
 * WAL-identity CAS from the clean checkpoint to in-flight (`inFlightChunk = nextChunkIndex`,
 * `resumePending` cleared) so a mid-send crash fails closed as `uncertainRestart`.
 */
export async function armNextQuestionChunkInFlight(
  runner: PendingCardReplyRunner,
  ctx: PendingCardReplyContext,
  checkpointWal: PendingQuestionDeliveryProgress,
  nextChunkIndex: number,
  walTarget: QuestionDeliveryWalTarget,
  questionRoomId: string | undefined,
  effectiveSignal?: AbortSignal,
): Promise<QuestionChunkTransitionResult> {
  if (
    !isOwnQuestionWalActive(runner, checkpointWal) ||
    !canMutateOwnQuestionWal(runner, walTarget)
  ) {
    return { status: "conflict" };
  }
  if (!isLocallyAliveForWalWrite(runner, questionRoomId, effectiveSignal)) {
    if (isRunnerLocallyAliveForWalWrite(runner, questionRoomId)) {
      ctx.scheduleRetry?.(500);
    }
    return { status: "deferred" };
  }
  const { resumePending: _clearedResume, ...inFlightBase } = checkpointWal;
  const inFlightWal: PendingQuestionDeliveryProgress = {
    ...inFlightBase,
    inFlightChunk: nextChunkIndex,
  };
  const armCas = buildRoomCasFields(runner, questionRoomId);
  const armRes = await reportQuestionWalStatus(ctx.teamHub, runner.bindingId, {
    ...armCas.fields,
    ...buildQuestionWalCasFields(checkpointWal),
    adapter_state_patch: {
      pending_question_delivery:
        serializePendingQuestionDeliveryProgress(inFlightWal),
    },
  });
  if (!armRes.ok) {
    if (armRes.reason === "conflict") {
      return { status: "conflict" };
    }
    ctx.scheduleRetry?.(500);
    return { status: "deferred" };
  }
  recordRoomCasSuccess(runner, questionRoomId, armCas);
  if (
    !isOwnQuestionWalActive(runner, checkpointWal) ||
    !canMutateOwnQuestionWal(runner, walTarget)
  ) {
    return { status: "conflict" };
  }
  if (!isLocallyAliveForWalWrite(runner, questionRoomId, effectiveSignal)) {
    return { status: "deferred" };
  }
  runner.pendingQuestionDelivery = inFlightWal;
  return { status: "ok", wal: inFlightWal };
}

/**
 * Retries clearing an orphaned zero-send `dispatching_question` WAL in TeamHub
 * after an earlier confirmed-not-sent cleanup failed transiently.
 */
export async function cleanupZeroSendQuestionWal(
  runner: PendingCardReplyRunner,
  ctx: PendingCardReplyContext,
  callSignal?: AbortSignal,
): Promise<QuestionWalRecoveryResult> {
  const wal = runner.pendingQuestionDelivery;
  if (
    !wal ||
    wal.phase !== "dispatching_question" ||
    wal.cardSent ||
    wal.ambiguousDelivery ||
    wal.sentChunks !== 0 ||
    wal.confirmedNotSent !== true
  ) {
    return "noop";
  }
  const walRoomId = wal.roomId ?? runner.roomId;
  const effectiveSignal = resolveEffectiveSignal(runner.signal, callSignal);
  if (!isLocallyAliveForWalWrite(runner, walRoomId, effectiveSignal)) {
    return "error";
  }
  const clearCas = buildRoomCasFields(runner, walRoomId);
  const clearRes = await reportQuestionWalStatus(
    ctx.teamHub,
    runner.bindingId,
    {
      ...clearCas.fields,
      ...buildQuestionWalCasFields(wal),
      adapter_state_patch: { pending_question_delivery: null },
    },
  );
  if (!clearRes.ok) {
    return clearRes.reason === "conflict" ? "noop" : "error";
  }
  recordRoomCasSuccess(runner, walRoomId, clearCas);
  if (runner.pendingQuestionDelivery === wal) {
    runner.pendingQuestionDelivery = undefined;
  }
  return "committed";
}

/**
 * Automatically resumes a partially-sent multi-chunk `dispatching_question`
 * WAL (`sentChunks > 0 && resumePending === true`) from the background/outbound
 * loop without relying on Discord interaction replays and without duplicating
 * any already-sent prefix chunks.
 */
export async function resumePendingQuestionDelivery(
  runner: PendingCardReplyRunner,
  ctx: PendingCardReplyContext,
  callSignal?: AbortSignal,
): Promise<QuestionWalRecoveryResult> {
  const wal = runner.pendingQuestionDelivery;
  if (
    !wal ||
    wal.phase !== "dispatching_question" ||
    wal.cardSent ||
    wal.ambiguousDelivery ||
    wal.uncertainRestart ||
    wal.inFlightChunk !== undefined ||
    wal.sentChunks <= 0 ||
    wal.resumePending !== true ||
    !wal.nextState ||
    !wal.nextPrompt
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
    const clearRes = await reportQuestionWalStatus(
      ctx.teamHub,
      runner.bindingId,
      {
        ...clearCas.fields,
        ...buildQuestionWalCasFields(wal),
        adapter_state_patch: { pending_question_delivery: null },
      },
    );
    if (!clearRes.ok) {
      return clearRes.reason === "conflict" ? "noop" : "error";
    }
    recordRoomCasSuccess(runner, walRoomId, clearCas);
    if (runner.pendingQuestionDelivery === wal) {
      runner.pendingQuestionDelivery = undefined;
    }
    ctx.rememberHandledCard(wal.sourceExternalId);
    return "committed";
  }

  if (runner.adapter.canSend) {
    const preflight = runner.adapter.canSend();
    if (!preflight.ok) {
      if (preflight.cooldownSec && preflight.cooldownSec > 0) {
        ctx.scheduleRetry?.(preflight.cooldownSec * 1000);
        return "deferred";
      }
      return "error";
    }
  }

  if (ctx.teamHub.checkDecisionOpen) {
    const openState = await ctx.teamHub.checkDecisionOpen(
      runner.bindingId,
      wal.decisionId,
      effectiveSignal,
    );
    if (openState === "error") {
      ctx.scheduleRetry?.(1_000);
      return "error";
    }
    if (openState === "closed") {
      if (
        effectiveSignal?.aborted ||
        !isRunnerActive(runner, runner.roomId ? walRoomId : undefined)
      ) {
        return "error";
      }
      if (!isOwnQuestionWalActive(runner, wal)) {
        return "noop";
      }
      const closeCas = buildRoomCasFields(runner, walRoomId);
      const closedRes = await reportQuestionWalStatus(
        ctx.teamHub,
        runner.bindingId,
        {
          ...closeCas.fields,
          ...buildQuestionWalCasFields(wal),
          clear_pending_card: true,
          clear_pending_card_decision_id: wal.decisionId,
          adapter_state_patch: {
            active_card_ref: null,
            pending_question_delivery: null,
          },
        },
      );
      if (!closedRes.ok) {
        return closedRes.reason === "conflict" ? "noop" : "error";
      }
      recordRoomCasSuccess(runner, walRoomId, closeCas);
      if (isOwnQuestionWalActive(runner, wal)) {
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
  if (!isOwnQuestionWalActive(runner, wal)) {
    return "noop";
  }
  if (isWalSupersededByNewerState(runner, wal, walRoomId)) {
    return "noop";
  }

  const runnerForSend: PendingCardReplyRunner =
    effectiveSignal && effectiveSignal !== runner.signal
      ? { ...runner, signal: effectiveSignal }
      : runner;
  const authRoomGuard = runner.roomId ? walRoomId : undefined;
  if (
    !(await verifyRunnerAuthorized(
      runnerForSend,
      {
        teamHub: ctx.teamHub,
        onBindingRevoked: ctx.onBindingRevoked,
      },
      authRoomGuard,
    ))
  ) {
    if (
      !effectiveSignal?.aborted &&
      isRunnerActive(runner, runner.roomId ? walRoomId : undefined)
    ) {
      ctx.scheduleRetry?.(1_000);
      return "deferred";
    }
    return "error";
  }
  if (
    !isOwnQuestionWalActive(runner, wal) ||
    isWalSupersededByNewerState(runner, wal, walRoomId)
  ) {
    return "noop";
  }

  const walTarget: QuestionDeliveryWalTarget =
    wal.roomSeq !== undefined
      ? {
          roomId: walRoomId,
          roomSeq: wal.roomSeq,
          decisionId: wal.decisionId,
        }
      : resolveQuestionDeliveryTargetForRunner(
          runner,
          wal.decisionId,
          runner.pendingCard,
        );
  const { resumePending: _clearedResume, ...inFlightWalBase } = wal;
  let qProgress: PendingQuestionDeliveryProgress = {
    ...inFlightWalBase,
    inFlightChunk: wal.sentChunks,
  };
  // Pre-send durability barrier: transition WAL from clean checkpoint to
  // `inFlightChunk = wal.sentChunks` (clearing `resumePending`) under atomic
  // WAL-identity CAS BEFORE sending the next unsent chunk/card.
  const preSendCas = buildRoomCasFields(runner, walRoomId);
  const preSendRes = await reportQuestionWalStatus(
    ctx.teamHub,
    runner.bindingId,
    {
      ...preSendCas.fields,
      ...buildQuestionWalCasFields(wal),
      adapter_state_patch: {
        pending_question_delivery:
          serializePendingQuestionDeliveryProgress(qProgress),
      },
    },
  );
  if (!preSendRes.ok) {
    if (preSendRes.reason === "conflict") {
      return "noop";
    }
    ctx.scheduleRetry?.(500);
    return "error";
  }
  recordRoomCasSuccess(runner, walRoomId, preSendCas);
  if (
    !isOwnQuestionWalActive(runner, wal) ||
    isWalSupersededByNewerState(runner, wal, walRoomId)
  ) {
    return "noop";
  }
  if (
    effectiveSignal?.aborted ||
    !isRunnerActive(runner, runner.roomId ? walRoomId : undefined)
  ) {
    return "error";
  }
  runner.pendingQuestionDelivery = qProgress;

  const sendAuth: OutboundSendAuth = {
    ctx: {
      teamHub: ctx.teamHub,
      onBindingRevoked: ctx.onBindingRevoked,
    },
    ...(walRoomId ? { eventRoomId: walRoomId } : {}),
  };
  let sendPatch: Record<string, unknown> | undefined = qProgress.sendPatch
    ? { ...qProgress.sendPatch }
    : undefined;
  const mergeSendPatch = (patch: Record<string, unknown> | undefined): void => {
    if (patch) sendPatch = { ...sendPatch, ...patch };
  };

  const handleResumeFailure = async (
    outcome: Extract<
      Awaited<ReturnType<typeof sendTextWithRetry>>,
      { readonly ok: false }
    >,
  ): Promise<QuestionWalRecoveryResult> => {
    if (
      !isOwnQuestionWalActive(runner, qProgress) ||
      isWalSupersededByNewerState(runner, qProgress, walRoomId)
    ) {
      return "noop";
    }
    if (isPermanentSendRejection(outcome)) {
      recordRunnerSendFailureRateLimitState(runner, outcome);
      const termCas = buildRoomCasFields(runner, walRoomId);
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
          clear_pending_card_decision_id: wal.decisionId,
          adapter_state_patch: {
            ...sendPatch,
            active_card_ref: null,
            pending_question_delivery: null,
          },
        },
      );
      if (!termRes.ok && termRes.reason === "conflict") {
        return "noop";
      }
      if (termRes.ok) recordRoomCasSuccess(runner, walRoomId, termCas);
      if (isOwnQuestionWalActive(runner, qProgress)) {
        runner.pendingQuestionDelivery = undefined;
      }
      if (runner.pendingCard?.decisionId === wal.decisionId) {
        runner.pendingCard = undefined;
        runner.adapter.syncPendingCard?.(undefined);
      }
      ctx.rememberHandledCard(wal.sourceExternalId);
      if (
        outcome.errorCode !== "TELEGRAM_BOT_BLOCKED" &&
        outcome.errorCode !== "DISCORD_DM_BLOCKED"
      ) {
        await ctx.sendNotice("Please open Linger to complete this prompt.");
      }
      return "closed";
    }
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
      const ambigCas = buildRoomCasFields(runner, walRoomId);
      const ambigRes = await reportQuestionWalStatus(
        ctx.teamHub,
        runner.bindingId,
        {
          ...ambigCas.fields,
          ...buildQuestionWalCasFields(qProgress),
          runtime_status: outcome.runtimeStatus ?? "error",
          runtime_error_code: outcome.errorCode,
          adapter_state_patch: {
            pending_question_delivery:
              serializePendingQuestionDeliveryProgress(ambiguousWal),
          },
        },
      );
      if (!ambigRes.ok && ambigRes.reason === "conflict") {
        return "noop";
      }
      if (ambigRes.ok) recordRoomCasSuccess(runner, walRoomId, ambigCas);
      if (isOwnQuestionWalActive(runner, qProgress)) {
        runner.pendingQuestionDelivery = ambiguousWal;
      }
      return "error";
    }
    const confirmedNotSent = isConfirmedNotSentOutcome(outcome);
    const canonicalCooldown = recordRunnerSendFailureRateLimitState(
      runner,
      outcome,
    );
    const resumable =
      confirmedNotSent &&
      isLocallyAliveForWalWrite(runner, walRoomId, effectiveSignal);
    const { inFlightChunk: _clearedInFlight, ...cleanBase } = qProgress;
    const nextWal: PendingQuestionDeliveryProgress = resumable
      ? {
          ...cleanBase,
          resumePending: true,
          ...(sendPatch ? { sendPatch } : {}),
        }
      : {
          ...qProgress,
          ...(sendPatch ? { sendPatch } : {}),
        };
    if (
      !isAbortedSendOutcome(outcome) ||
      isLocallyAliveForWalWrite(runner, walRoomId, effectiveSignal)
    ) {
      const failCas = buildRoomCasFields(runner, walRoomId);
      const failRes = await reportQuestionWalStatus(
        ctx.teamHub,
        runner.bindingId,
        {
          ...failCas.fields,
          ...buildQuestionWalCasFields(qProgress),
          ...(outcome.runtimeStatus
            ? { runtime_status: outcome.runtimeStatus }
            : {}),
          ...(outcome.runtimeStatus
            ? { runtime_error_code: outcome.errorCode }
            : {}),
          ...(canonicalCooldown ? { cooldown_until: canonicalCooldown } : {}),
          adapter_state_patch: {
            pending_question_delivery:
              serializePendingQuestionDeliveryProgress(nextWal),
          },
        },
      );
      if (!failRes.ok && failRes.reason === "conflict") {
        return "noop";
      }
      if (failRes.ok) recordRoomCasSuccess(runner, walRoomId, failCas);
    }
    if (!isOwnQuestionWalActive(runner, qProgress)) {
      return "noop";
    }
    runner.pendingQuestionDelivery = nextWal;
    if (resumable) {
      ctx.scheduleRetry?.(
        outcome.cooldownSec && outcome.cooldownSec > 0
          ? outcome.cooldownSec * 1000
          : 1_000,
      );
      return "deferred";
    }
    return "error";
  };

  const rateLimitSnapshot = captureOutboundRateLimitSnapshot(runner);
  if (runner.adapter.sendCard) {
    const allPromptChunks = runner.adapter.splitPlainText
      ? runner.adapter.splitPlainText(wal.nextPrompt)
      : runner.adapter.splitText
        ? runner.adapter.splitText(wal.nextPrompt)
        : channelText(wal.nextPrompt, runner.adapter.capabilities.maxTextChars);
    const leadingChunks =
      allPromptChunks.length > 1 ? allPromptChunks.slice(0, -1) : [];
    const finalCardText =
      allPromptChunks[allPromptChunks.length - 1] ?? wal.nextPrompt;

    for (let i = qProgress.sentChunks; i < leadingChunks.length; i += 1) {
      const outcome = await sendTextWithRetry(
        runnerForSend,
        leadingChunks[i]!,
        runner.outboundSeq,
        undefined,
        sendAuth,
      );
      if (!outcome.ok) {
        return handleResumeFailure(outcome);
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
        walTarget,
        walRoomId,
        effectiveSignal,
      );
      if (checkpoint.status === "conflict") return "noop";
      if (checkpoint.status === "deferred") return "deferred";
      const armed = await armNextQuestionChunkInFlight(
        runner,
        ctx,
        checkpoint.wal,
        i + 1,
        walTarget,
        walRoomId,
        effectiveSignal,
      );
      if (armed.status === "conflict") return "noop";
      if (armed.status === "deferred") return "deferred";
      qProgress = armed.wal;
    }

    const cardOutcome = await sendCardWithRetry(
      runnerForSend,
      {
        text: finalCardText,
        state: wal.nextState,
        roomSeq: runner.outboundSeq,
        deferActivation: true,
      },
      sendAuth,
    );
    if (!cardOutcome.ok) {
      return handleResumeFailure(cardOutcome);
    }
    mergeSendPatch(cardOutcome.adapterStatePatch);
    const sentCardNextState: PendingQuestionCardState = {
      ...wal.nextState,
      ...(cardOutcome.sentAtMs !== undefined
        ? { promptedAtMs: cardOutcome.sentAtMs }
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
      ...(cardOutcome.sentMessageId !== undefined
        ? { sentMessageId: cardOutcome.sentMessageId }
        : {}),
      ...(sendPatch ? { sendPatch } : {}),
      ...(cardOutcome.sentAtMs !== undefined
        ? { sentAtMs: cardOutcome.sentAtMs }
        : {}),
    };
  } else {
    const promptChunks = channelText(
      wal.nextPrompt,
      runner.adapter.capabilities.maxTextChars,
    );
    let lastSentMessageId: string | number | undefined;
    let lastSentAtMs: number | undefined;
    for (let i = qProgress.sentChunks; i < promptChunks.length; i += 1) {
      const outcome = await sendTextWithRetry(
        runnerForSend,
        promptChunks[i]!,
        runner.outboundSeq,
        undefined,
        sendAuth,
      );
      if (!outcome.ok) {
        return handleResumeFailure(outcome);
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
          walTarget,
          walRoomId,
          effectiveSignal,
        );
        if (checkpoint.status === "conflict") return "noop";
        if (checkpoint.status === "deferred") return "deferred";
        const armed = await armNextQuestionChunkInFlight(
          runner,
          ctx,
          checkpoint.wal,
          i + 1,
          walTarget,
          walRoomId,
          effectiveSignal,
        );
        if (armed.status === "conflict") return "noop";
        if (armed.status === "deferred") return "deferred";
        qProgress = armed.wal;
      }
    }
    const sentTextNextState: PendingQuestionCardState = {
      ...wal.nextState,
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
  }

  // Strictly verify local ownership BEFORE any receipt or commit write, and
  // enforce atomic WAL-identity CAS in SQL so a concurrent newer Card B that
  // cleared or replaced A's WAL in DB ALWAYS rejects A's late commit with 409.
  if (
    !isOwnQuestionWalActive(runner, qProgress) ||
    isWalSupersededByNewerState(runner, qProgress, walRoomId) ||
    !isRunnerActive(runner, runner.roomId ? walRoomId : undefined)
  ) {
    return "noop";
  }

  const receiptCas = buildRoomCasFields(runner, walRoomId);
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
  if (!receiptRes.ok && receiptRes.reason === "conflict") {
    return "noop";
  }
  if (receiptRes.ok) {
    recordRoomCasSuccess(runner, walRoomId, receiptCas);
  }
  if (
    !isOwnQuestionWalActive(runner, qProgress) ||
    isWalSupersededByNewerState(runner, qProgress, walRoomId)
  ) {
    return "noop";
  }
  runner.pendingQuestionDelivery = qProgress;

  const rateLimitClear = resolveConditionalRateLimitClearFields(
    runner,
    runner.roomId ? walRoomId : undefined,
    true,
    rateLimitSnapshot,
  );
  const committedNextState = qProgress.nextState ?? wal.nextState;
  const commitCas = buildRoomCasFields(runner, walRoomId);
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
      pending_card: committedNextState as unknown as Record<string, unknown>,
      touch_inbound: true,
      adapter_state_patch: {
        ...qProgress.sendPatch,
        pending_question_delivery: null,
      },
    },
  );
  if (!commitRes.ok) {
    if (commitRes.reason === "conflict") {
      return "noop";
    }
    ctx.scheduleRetry?.(250);
    return "error";
  }
  recordRoomCasSuccess(runner, walRoomId, commitCas);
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
  const currentCard = runner.pendingCard;
  const canInstallNext =
    currentCard === undefined ||
    (currentCard.kind === "question" &&
      currentCard.decisionId === wal.decisionId &&
      currentCard.version === wal.version &&
      currentCard.currentIndex < wal.stepIndex);
  if (canInstallNext) {
    runner.pendingCard = committedNextState;
    runner.adapter.syncPendingCard?.(committedNextState);
  }
  ctx.rememberHandledCard(wal.sourceExternalId);
  return "committed";
}
