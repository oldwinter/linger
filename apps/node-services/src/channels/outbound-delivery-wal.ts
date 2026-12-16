import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import type {
  AdapterStatusUpdate,
  AdapterStatusWriteOutcome,
  AuthoritativeChannelRuntimeState,
  ChannelRuntimeStatus,
  OutboundBeforePhysicalSendHook,
  OutboundDisarmPhysicalSendHook,
  SendPreflight,
} from "./adapter.js";
import {
  clearInFlightOutboundProgress,
  commitConditionalRateLimitClear,
  isRateLimitErrorCode,
  isRunnerActive,
  recordRunnerSendFailureRateLimitState,
  reportSendFailure,
  sendTextWithRetry,
  serializeOutboundEventProgress,
  stripActiveCardRef,
  withAmbiguousOutboundProgress,
  withInFlightOutboundProgress,
  type AmbiguousOutboundStage,
  type ConditionalRateLimitClearResult,
  type OutboundDeliveryContext,
  type OutboundEventProgress,
  type OutboundInFlightIntent,
  type OutboundRunnerState,
  type OutboundSendFailure,
} from "./outbound-delivery-helpers.js";
import {
  isQuestionDeliveryProtectedForEvent,
  type PendingCardTransition,
} from "./pending-card-codec.js";
import {
  isPendingCardNewerThanEventSeq,
  shouldClearSupersededPendingCardAtWatermark,
} from "./supervisor-room-state.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelOutboundEvent,
  InternalIMChannelStatusReport,
} from "./teamhub-client.js";

export interface OutboundRoomCasFields {
  readonly outbound_room_id?: string;
  readonly expected_outbound_room_id?: string;
  readonly expected_outbound_room_epoch?: number;
}

/**
 * Handles an outbound event paused on either an explicit `ambiguousDelivery`
 * or a hydrated `inFlightIntent` left behind by a crash or failed post-send
 * status write-back. Retries ONLY the TeamHub failure status write-back and
 * NEVER re-POSTs the message/card/media to the external channel.
 */
export async function handlePausedAmbiguousOutbound(
  runner: OutboundRunnerState,
  event: InternalIMChannelOutboundEvent,
  ctx: OutboundDeliveryContext,
  eventRoomId: string,
  progress: OutboundEventProgress,
  roomCas: OutboundRoomCasFields,
): Promise<false> {
  let current = progress;
  if (!current.ambiguousDelivery && current.inFlightIntent) {
    const errorCode =
      runner.adapter.provider === "discord"
        ? "DISCORD_AMBIGUOUS_DELIVERY"
        : "CHANNEL_AMBIGUOUS_DELIVERY";
    const promoted = withAmbiguousOutboundProgress(
      current,
      current.inFlightIntent.stage,
      current.inFlightIntent.index,
      errorCode,
      true,
    );
    if (promoted) {
      current = promoted;
      runner.outboundProgress = current;
    }
  }
  const ambiguous = current.ambiguousDelivery;
  if (!ambiguous) {
    return false;
  }
  if (current.ambiguousPersistPending && isRunnerActive(runner, eventRoomId)) {
    const failure = {
      errorCode: ambiguous.errorCode,
      runtimeStatus: "error" as const,
      ambiguousDelivery: true,
    };
    recordRunnerSendFailureRateLimitState(runner, failure);
    const persisted = await reportSendFailure(
      ctx,
      runner.bindingId,
      failure,
      { outbound_progress: serializeOutboundEventProgress(current) },
      roomCas,
    );
    if (persisted && runner.outboundProgress === current) {
      const { ambiguousPersistPending: _pending, ...settled } = current;
      runner.outboundProgress = settled;
    }
  }
  ctx.logger.log("warn", "channels.outbound_paused_ambiguous_delivery", {
    binding_id: runner.bindingId,
    room_seq: event.room_seq,
    stage: ambiguous.stage,
    index: ambiguous.index,
    error_code: ambiguous.errorCode,
  });
  return false;
}

/**
 * Write-Ahead Intent barrier: persists `inFlightIntent` (and optional
 * `pending_card_transition`) into TeamHub BEFORE dispatching a non-idempotent
 * external channel POST. If persistence fails, returns `undefined` so the
 * caller aborts before ever touching the external API.
 */
export async function persistOutboundInFlightIntent(
  runner: OutboundRunnerState,
  ctx: OutboundDeliveryContext,
  eventRoomId: string,
  progress: OutboundEventProgress,
  intent: OutboundInFlightIntent | undefined,
  adapterStatePatch: Record<string, unknown> | undefined,
  roomCas: OutboundRoomCasFields,
  pendingTransition?: PendingCardTransition,
): Promise<OutboundEventProgress | undefined> {
  if (!isRunnerActive(runner, eventRoomId)) return undefined;
  const nextProgress = intent
    ? withInFlightOutboundProgress(progress, intent)
    : progress;
  const walPatch: Record<string, unknown> = {
    ...adapterStatePatch,
    outbound_progress: serializeOutboundEventProgress(nextProgress),
    ...(pendingTransition
      ? { pending_card_transition: pendingTransition }
      : {}),
  };
  const walSaved = await ctx.teamHub.reportStatus(runner.bindingId, {
    ...roomCas,
    adapter_state_patch: walPatch,
  });
  if (!walSaved || !isRunnerActive(runner, eventRoomId)) {
    ctx.logger.log(
      "warn",
      intent
        ? "channels.outbound_in_flight_intent_wal_failed"
        : "channels.pending_card_transition_wal_failed",
      {
        binding_id: runner.bindingId,
        room_seq: intent?.roomSeq ?? pendingTransition?.roomSeq,
        ...(intent ? { stage: intent.stage, index: intent.index } : {}),
        ...(pendingTransition
          ? { decision_id: pendingTransition.decisionId }
          : {}),
      },
    );
    return undefined;
  }
  runner.outboundProgress = nextProgress;
  if (pendingTransition) {
    runner.pendingCardTransition = pendingTransition;
    if (
      runner.pendingCard &&
      runner.pendingCard.decisionId !== pendingTransition.decisionId
    ) {
      runner.adapter.syncPendingCard?.(undefined);
    }
  }
  return nextProgress;
}

/**
 * Persists a clean resumable `outbound_progress` checkpoint (`inFlightIntent`
 * cleared) to TeamHub under same-room CAS. Used both after a confirmed 2xx
 * intermediate chunk/attachment when further steps remain in the same event AND
 * before sleeping for an inline HTTP 429 retry so a cold restart during a
 * preflight auth `GET` or 429 wait never halts the channel as ambiguous.
 */
export async function persistCleanOutboundProgressCheckpoint(
  runner: OutboundRunnerState,
  ctx: OutboundDeliveryContext,
  eventRoomId: string,
  progress: OutboundEventProgress,
  adapterStatePatch: Record<string, unknown> | undefined,
  roomCas: OutboundRoomCasFields,
): Promise<OutboundEventProgress | undefined> {
  if (!isRunnerActive(runner, eventRoomId)) return undefined;
  const cleaned = clearInFlightOutboundProgress(progress);
  const saved = await ctx.teamHub.reportStatus(runner.bindingId, {
    ...roomCas,
    adapter_state_patch: {
      ...adapterStatePatch,
      outbound_progress: serializeOutboundEventProgress(cleaned),
    },
  });
  if (!saved || !isRunnerActive(runner, eventRoomId)) {
    return undefined;
  }
  runner.outboundProgress = cleaned;
  return cleaned;
}

export interface OutboundPhysicalSendBarrier {
  readonly beforePhysicalSend?: OutboundBeforePhysicalSendHook;
  readonly disarmPhysicalSend?: OutboundDisarmPhysicalSendHook;
}

export interface OutboundDeliveryStepWal {
  readonly makeStepBarrier: (
    stage: AmbiguousOutboundStage,
    index: number,
    includePendingTransition?: boolean,
  ) => OutboundPhysicalSendBarrier;
  readonly checkpointCompletedStep: (hasMoreSteps: boolean) => Promise<boolean>;
}

/**
 * Coordinates per-POST Write-Ahead `inFlightIntent` / `pending_card_transition`
 * arming (strictly after auth `GET` + DM setup), short HTTP 429 disarming back
 * to clean resumable checkpoints, and post-2xx intermediate step checkpoints.
 */
export function createOutboundDeliveryStepWal(params: {
  readonly runner: OutboundRunnerState;
  readonly ctx: OutboundDeliveryContext;
  readonly eventRoomId: string;
  readonly roomSeq: number;
  readonly messageId: string | undefined;
  readonly deferredWatermark: boolean;
  readonly persistInFlightIntent: boolean;
  readonly expectedTransition: PendingCardTransition | undefined;
  readonly initialTransitionPersisted: boolean;
  readonly getProgress: () => OutboundEventProgress | undefined;
  readonly setProgress: (next: OutboundEventProgress | undefined) => void;
  readonly getAdapterStatePatch: () => Record<string, unknown> | undefined;
  readonly roomCas: () => OutboundRoomCasFields;
}): OutboundDeliveryStepWal {
  const {
    runner,
    ctx,
    eventRoomId,
    roomSeq,
    messageId,
    deferredWatermark,
    persistInFlightIntent,
    expectedTransition,
    getProgress,
    setProgress,
    getAdapterStatePatch,
    roomCas,
  } = params;
  let transitionPersisted = params.initialTransitionPersisted;

  const persistIntent = async (
    stage: AmbiguousOutboundStage,
    index: number,
    includePendingTransition = false,
  ): Promise<boolean> => {
    const progress = getProgress();
    if (!deferredWatermark || !progress) return true;
    let pendingTransition: PendingCardTransition | undefined;
    if (
      includePendingTransition &&
      !transitionPersisted &&
      expectedTransition
    ) {
      if (
        runner.pendingCardTransition &&
        runner.pendingCardTransition.roomId === eventRoomId &&
        runner.pendingCardTransition.roomSeq > roomSeq
      ) {
        transitionPersisted = true;
      } else {
        pendingTransition = expectedTransition;
      }
    }
    if (!persistInFlightIntent && !pendingTransition) {
      return true;
    }
    const intent: OutboundInFlightIntent | undefined = persistInFlightIntent
      ? {
          stage,
          index,
          ...(messageId ? { messageId } : {}),
          roomId: eventRoomId,
          roomSeq,
          ...(runner.outboundRoomEpoch !== undefined
            ? { roomEpoch: runner.outboundRoomEpoch }
            : {}),
        }
      : undefined;
    const updated = await persistOutboundInFlightIntent(
      runner,
      ctx,
      eventRoomId,
      progress,
      intent,
      getAdapterStatePatch(),
      roomCas(),
      pendingTransition,
    );
    if (!updated) return false;
    setProgress(updated);
    if (pendingTransition) {
      transitionPersisted = true;
    }
    return true;
  };

  const makeStepBarrier = (
    stage: AmbiguousOutboundStage,
    index: number,
    includePendingTransition = false,
  ): OutboundPhysicalSendBarrier => {
    const hasPendingTransitionToWrite = (): boolean =>
      Boolean(
        includePendingTransition && !transitionPersisted && expectedTransition,
      );
    if (
      !deferredWatermark ||
      !getProgress() ||
      (!persistInFlightIntent && !hasPendingTransitionToWrite())
    ) {
      return {};
    }
    let isArmed = false;
    const beforePhysicalSend: OutboundBeforePhysicalSendHook = async (
      callSignal?: AbortSignal,
    ): Promise<boolean> => {
      if (callSignal?.aborted || !isRunnerActive(runner, eventRoomId)) {
        return false;
      }
      const cur = getProgress();
      if (!cur) return false;
      if (
        isArmed &&
        (!persistInFlightIntent ||
          (cur.inFlightIntent?.stage === stage &&
            cur.inFlightIntent.index === index)) &&
        !hasPendingTransitionToWrite()
      ) {
        return true;
      }
      const ok = await persistIntent(stage, index, includePendingTransition);
      if (!ok) {
        isArmed = false;
        return false;
      }
      if (callSignal?.aborted || !isRunnerActive(runner, eventRoomId)) {
        const afterArm = getProgress();
        if (persistInFlightIntent && afterArm?.inFlightIntent) {
          setProgress(
            await clearAbortedOutboundIntent(
              runner,
              ctx,
              eventRoomId,
              afterArm,
              true,
              getAdapterStatePatch(),
              roomCas(),
            ),
          );
        }
        isArmed = false;
        return false;
      }
      isArmed = persistInFlightIntent;
      return true;
    };
    const disarmPhysicalSend: OutboundDisarmPhysicalSendHook | undefined =
      persistInFlightIntent
        ? async (callSignal?: AbortSignal): Promise<boolean> => {
            if (callSignal?.aborted) {
              return false;
            }
            const cur = getProgress();
            if (!isArmed && !cur?.inFlightIntent) {
              return true;
            }
            if (!cur?.inFlightIntent) {
              isArmed = false;
              return true;
            }
            const disarmed = await persistCleanOutboundProgressCheckpoint(
              runner,
              ctx,
              eventRoomId,
              cur,
              getAdapterStatePatch(),
              roomCas(),
            );
            if (!disarmed) {
              return false;
            }
            setProgress(disarmed);
            isArmed = false;
            return true;
          }
        : undefined;
    return {
      beforePhysicalSend,
      ...(disarmPhysicalSend ? { disarmPhysicalSend } : {}),
    };
  };

  const checkpointCompletedStep = async (
    hasMoreSteps: boolean,
  ): Promise<boolean> => {
    const progress = getProgress();
    if (!persistInFlightIntent || !progress || !hasMoreSteps) {
      return true;
    }
    const checkpointed = await persistCleanOutboundProgressCheckpoint(
      runner,
      ctx,
      eventRoomId,
      progress,
      getAdapterStatePatch(),
      roomCas(),
    );
    if (!checkpointed) return false;
    setProgress(checkpointed);
    return true;
  };

  return { makeStepBarrier, checkpointCompletedStep };
}

/**
 * Clears an in-flight intent when a send aborted with `confirmedNotSent === true`
 * (for example, pre-send `/active` returning HTTP 503 or pre-send airgap block)
 * so transient pre-send aborts never wedge the channel as ambiguous. When
 * `confirmedNotSent` is false (mid-flight abort), keeps `inFlightIntent` intact
 * so the next poll or restart fails closed without duplicating the POST.
 */
export async function clearAbortedOutboundIntent(
  runner: OutboundRunnerState,
  ctx: OutboundDeliveryContext,
  eventRoomId: string,
  progress: OutboundEventProgress | undefined,
  confirmedNotSent: boolean,
  adapterStatePatch: Record<string, unknown> | undefined,
  roomCas: OutboundRoomCasFields,
): Promise<OutboundEventProgress | undefined> {
  if (!progress?.inFlightIntent || !confirmedNotSent) {
    return progress;
  }
  const cleaned = clearInFlightOutboundProgress(progress);
  runner.outboundProgress = cleaned;
  const locallyAlive =
    !runner.signal?.aborted &&
    (!runner.isActive || runner.isActive()) &&
    (!eventRoomId || runner.roomId === eventRoomId);
  if (locallyAlive) {
    await ctx.teamHub.reportStatus(runner.bindingId, {
      ...roomCas,
      adapter_state_patch: {
        ...adapterStatePatch,
        outbound_progress: serializeOutboundEventProgress(cleaned),
      },
    });
  }
  return cleaned;
}

/**
 * Settles a decision card event whose TeamHub decision is already closed,
 * atomically clearing any pre-transition active card, `active_card_ref`,
 * `pending_question_delivery`, and `pending_card_transition` before advancing
 * the outbound watermark.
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
    readonly roomCas: OutboundRoomCasFields;
  },
): Promise<boolean> {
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
  const clearUnconditionally =
    matchesPendingTransition ||
    hadDispatchProgress ||
    params.hasAdvancedQuestionWal ||
    params.hasOlderSupersededCard;
  const clearActiveCard =
    clearUnconditionally ||
    runner.pendingCard?.decisionId === nextPendingCard.decisionId;
  const clearMatchingQuestionDelivery =
    (clearUnconditionally ||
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
  const closedPatch: Record<string, unknown> = {
    ...(params.deferredWatermark
      ? {
          outbound_progress: null,
          ...(!hasNewerTransition ? { pending_card_transition: null } : {}),
        }
      : {}),
    ...(clearMatchingQuestionDelivery
      ? { pending_question_delivery: null }
      : {}),
    ...(clearActiveCard ? { active_card_ref: null } : {}),
  };
  const ok = await ctx.teamHub.reportStatus(runner.bindingId, {
    ...params.roomCas,
    outbound_room_seq: event.room_seq,
    clear_pending_card: true,
    ...(clearUnconditionally
      ? {}
      : { clear_pending_card_decision_id: nextPendingCard.decisionId }),
    ...(Object.keys(closedPatch).length > 0
      ? { adapter_state_patch: closedPatch }
      : {}),
  });
  if (!ok || !isRunnerActive(runner, eventRoomId)) return false;
  runner.outboundSeq = event.room_seq;
  if (params.deferredWatermark) {
    runner.outboundProgress = undefined;
    runner.armedCardProgressKey = undefined;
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
  if (clearActiveCard) {
    runner.pendingCard = undefined;
    runner.adapter.syncPendingCard?.(undefined);
  }
  return true;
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
  if (!ok || !isRunnerActive(runner, eventRoomId)) return false;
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
 * before advancing the outbound watermark.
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
  },
): Promise<boolean> {
  if (!isRunnerActive(runner, eventRoomId)) return false;
  const {
    nextPendingCard,
    skipCardSend,
    deferredWatermark,
    adapterStatePatch,
    roomCas,
  } = options;
  ctx.logger.log("warn", "channels.outbound_message_permanently_rejected", {
    binding_id: runner.bindingId,
    room_seq: event.room_seq,
    ...(event.message_id ? { message_id: event.message_id } : {}),
    error_code: failure.errorCode,
  });
  // When abandoning a new decision card B on permanent rejection (initial or
  // cold-start replay), atomically clear any prior pending card A, its
  // active_card_ref, and pending_question_delivery in the same DB update
  // BEFORE advancing the outbound watermark so queued replies never mis-approve A.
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
  const committed = await ctx.teamHub.reportStatus(runner.bindingId, {
    ...roomCas,
    ...(clearSupersededCard ? { clear_pending_card: true } : {}),
    ...(deferredWatermark ? { outbound_room_seq: event.room_seq } : {}),
    ...(failure.runtimeStatus ? { runtime_status: failure.runtimeStatus } : {}),
    runtime_error_code: failure.errorCode,
    ...(Object.keys(skipPatch).length > 0
      ? { adapter_state_patch: skipPatch }
      : {}),
  });
  if (!committed || !isRunnerActive(runner, eventRoomId)) return false;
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

const NON_CLEARABLE_RUNTIME_ERROR_CODES = new Set<string>([
  "DISCORD_AMBIGUOUS_DELIVERY",
  "CHANNEL_AMBIGUOUS_DELIVERY",
  "DISCORD_DM_BLOCKED",
  "DISCORD_FORBIDDEN",
  "DISCORD_UNAUTHORIZED",
  "DISCORD_DISALLOWED_INTENTS",
  "DISCORD_INVALID_INTENTS",
  "DISCORD_GATEWAY_FATAL",
  "TELEGRAM_BOT_BLOCKED",
  "TELEGRAM_UNAUTHORIZED",
]);

function isAdapterPreflightBlockingRuntimeUpdate(
  preflight: SendPreflight | undefined,
  targetStatus: ChannelRuntimeStatus,
): boolean {
  if (!preflight || preflight.ok) return false;
  if (
    preflight.runtimeStatus === "cooldown" ||
    isRateLimitErrorCode(preflight.errorCode) ||
    preflight.cooldownUntil !== undefined ||
    (preflight.cooldownSec !== undefined && preflight.cooldownSec > 0)
  ) {
    return true;
  }
  if (
    preflight.errorCode === "DISCORD_NOT_PAIRED" ||
    preflight.errorCode === "TELEGRAM_NOT_PAIRED"
  ) {
    return false;
  }
  if (
    preflight.runtimeStatus === "auth_expired" ||
    preflight.runtimeStatus === "conflict" ||
    NON_CLEARABLE_RUNTIME_ERROR_CODES.has(preflight.errorCode)
  ) {
    return true;
  }
  return targetStatus === "connected" && preflight.runtimeStatus === "error";
}

function isClearableAuthoritativeRuntimeState(
  state: AuthoritativeChannelRuntimeState,
  nowMs: number,
  targetStatus: ChannelRuntimeStatus,
): boolean {
  if (state.cooldownUntil) {
    const parsedUntil = Date.parse(state.cooldownUntil);
    if (Number.isFinite(parsedUntil) && parsedUntil > nowMs) {
      return false;
    }
  }
  if (
    state.runtimeStatus === "auth_expired" ||
    state.runtimeStatus === "conflict"
  ) {
    return false;
  }
  if (
    state.errorCode &&
    NON_CLEARABLE_RUNTIME_ERROR_CODES.has(state.errorCode)
  ) {
    return false;
  }
  if (targetStatus !== "connected" && state.runtimeStatus === "connected") {
    return true;
  }
  return (
    state.runtimeStatus === "starting" ||
    state.runtimeStatus === "disconnected" ||
    state.runtimeStatus === "cooldown" ||
    state.runtimeStatus === "error"
  );
}

function adoptAuthoritativeFutureCooldown(
  runner: OutboundRunnerState,
  state: AuthoritativeChannelRuntimeState,
  nowMs: number,
): void {
  if (!state.cooldownUntil) return;
  const parsedUntil = Date.parse(state.cooldownUntil);
  if (!Number.isFinite(parsedUntil) || parsedUntil <= nowMs) return;
  const existingUntil = runner.activeOutboundRateLimitCooldownUntil
    ? Date.parse(runner.activeOutboundRateLimitCooldownUntil)
    : Number.NaN;
  if (Number.isFinite(existingUntil) && existingUntil >= parsedUntil) {
    return;
  }
  const code = isRateLimitErrorCode(state.errorCode)
    ? state.errorCode
    : runner.adapter.provider === "discord"
      ? "DISCORD_RATE_LIMITED"
      : runner.adapter.provider === "telegram"
        ? "TELEGRAM_RATE_LIMITED"
        : "WECHAT_SESSION_COOLDOWN";
  recordRunnerSendFailureRateLimitState(
    runner,
    {
      runtimeStatus: "cooldown",
      errorCode: code,
      cooldownUntil: state.cooldownUntil,
    },
    state.cooldownUntil,
  );
}

/**
 * Runs a guarded conditional runtime clear (such as Discord `READY` clearing
 * an expired cooldown or startup status) with monotonic generation capture
 * BEFORE awaiting TeamHub, atomic server-side expected-snapshot CAS, and
 * authoritative snapshot recovery when a stale error/expired cooldown caused
 * the initial conditional predicate to miss.
 */
export async function runConditionalAdapterStatusClear(
  runner: OutboundRunnerState,
  update: AdapterStatusUpdate,
  deps: {
    readonly teamHub: Pick<ChannelsTeamHubClient, "reportStatus">;
    readonly signal?: AbortSignal;
    readonly buildReport: (
      next: AdapterStatusUpdate,
    ) => InternalIMChannelStatusReport;
    readonly reportDetailed: (
      bindingId: string,
      report: InternalIMChannelStatusReport,
      signal?: AbortSignal,
    ) => Promise<AdapterStatusWriteOutcome>;
  },
): Promise<AdapterStatusWriteOutcome> {
  const expectedConnGen =
    update.expectedConnectionGeneration ??
    runner.adapter.getConnectionGeneration?.();
  const isConnectionEpochCurrent = (): boolean => {
    if (runner.signal?.aborted || deps.signal?.aborted) {
      return false;
    }
    if (runner.isActive && !runner.isActive()) {
      return false;
    }
    if (expectedConnGen !== undefined) {
      const liveConnGen = runner.adapter.getConnectionGeneration?.();
      if (liveConnGen !== undefined && liveConnGen !== expectedConnGen) {
        return false;
      }
    }
    return true;
  };
  if (!isConnectionEpochCurrent()) {
    return {
      ok: false,
      reason: "conflict",
      status: 409,
      runtimeCleared: false,
    };
  }
  const cooldownMs = runner.activeOutboundRateLimitCooldownUntil
    ? Date.parse(runner.activeOutboundRateLimitCooldownUntil)
    : Number.NaN;
  const cooldownActive =
    isAdapterPreflightBlockingRuntimeUpdate(
      runner.adapter.canSend?.(),
      update.runtimeStatus,
    ) ||
    (Number.isFinite(cooldownMs) && cooldownMs > Date.now());
  const ambiguousPaused =
    runner.outboundProgress?.ambiguousDelivery !== undefined ||
    runner.pendingQuestionDelivery?.ambiguousDelivery === true;
  if (cooldownActive || ambiguousPaused) {
    if (update.adapterStatePatch && isConnectionEpochCurrent()) {
      await deps.reportDetailed(
        runner.bindingId,
        {
          adapter_state_patch: update.adapterStatePatch,
        },
        deps.signal,
      );
    }
    return {
      ok: false,
      reason: "conflict",
      status: 409,
      runtimeCleared: false,
    };
  }
  const {
    expectedRuntimeStatus: callerExpectedStatus,
    expectedRuntimeErrorCode: callerExpectedErrorCode,
    expectedCooldownUntil: callerExpectedCooldownUntil,
    expectedCooldownAbsent: _callerExpectedCooldownAbsent,
    expectedConnectionGeneration: _callerExpectedConnGen,
    ...baseUpdate
  } = update;
  const capturedRunnerGen = runner.outboundRateLimitGeneration ?? 0;
  const capturedAdapterGen = runner.adapter.getRateLimitGeneration?.();
  const trackedCode = runner.activeOutboundRateLimitErrorCode;
  const trackedCooldownUntil = runner.activeOutboundRateLimitCooldownUntil;
  const report = deps.buildReport({
    ...baseUpdate,
    conditionalRuntimeClear: true,
    ...(trackedCode
      ? {
          expectedRuntimeStatus: "cooldown",
          expectedRuntimeErrorCode: trackedCode,
          ...(trackedCooldownUntil
            ? { expectedCooldownUntil: trackedCooldownUntil }
            : { expectedCooldownAbsent: true }),
        }
      : {
          expectedRuntimeStatus:
            callerExpectedStatus ??
            (update.runtimeStatus === "connected" ? "starting" : "connected"),
          expectedRuntimeErrorCode: callerExpectedErrorCode ?? "",
          ...(callerExpectedCooldownUntil
            ? { expectedCooldownUntil: callerExpectedCooldownUntil }
            : { expectedCooldownAbsent: true }),
        }),
  });
  let outcome = await deps.reportDetailed(
    runner.bindingId,
    report,
    deps.signal,
  );
  if (!outcome.ok) return outcome;
  if (!isConnectionEpochCurrent()) {
    return {
      ok: false,
      reason: "conflict",
      status: 409,
      runtimeCleared: false,
      ...(outcome.runtimeState ? { runtimeState: outcome.runtimeState } : {}),
    };
  }

  const hasConcurrentLocalTransition = (): boolean =>
    !isConnectionEpochCurrent() ||
    (runner.outboundRateLimitGeneration ?? 0) !== capturedRunnerGen ||
    (capturedAdapterGen !== undefined &&
      runner.adapter.getRateLimitGeneration?.() !== capturedAdapterGen) ||
    isAdapterPreflightBlockingRuntimeUpdate(
      runner.adapter.canSend?.(),
      update.runtimeStatus,
    ) ||
    runner.outboundProgress?.ambiguousDelivery !== undefined ||
    runner.pendingQuestionDelivery?.ambiguousDelivery === true;

  if (outcome.runtimeCleared === false && outcome.runtimeState) {
    const snapshot = outcome.runtimeState;
    const nowMs = Date.now();
    if (
      update.runtimeStatus === "connected" &&
      snapshot.runtimeStatus === "connected" &&
      !snapshot.errorCode &&
      !snapshot.cooldownUntil
    ) {
      outcome = { ...outcome, runtimeCleared: true };
    } else if (
      !hasConcurrentLocalTransition() &&
      isClearableAuthoritativeRuntimeState(
        snapshot,
        nowMs,
        update.runtimeStatus,
      )
    ) {
      const { adapterStatePatch: _alreadyApplied, ...retryUpdate } = baseUpdate;
      const retryReport = deps.buildReport({
        ...retryUpdate,
        conditionalRuntimeClear: true,
        expectedRuntimeStatus: snapshot.runtimeStatus,
        expectedRuntimeErrorCode: snapshot.errorCode ?? "",
        ...(snapshot.cooldownUntil
          ? { expectedCooldownUntil: snapshot.cooldownUntil }
          : { expectedCooldownAbsent: true }),
      });
      if (!isConnectionEpochCurrent()) {
        return {
          ok: false,
          reason: "conflict",
          status: 409,
          runtimeCleared: false,
          ...(outcome.runtimeState
            ? { runtimeState: outcome.runtimeState }
            : {}),
        };
      }
      outcome = await deps.reportDetailed(
        runner.bindingId,
        retryReport,
        deps.signal,
      );
      if (!outcome.ok) return outcome;
      if (!isConnectionEpochCurrent()) {
        return {
          ok: false,
          reason: "conflict",
          status: 409,
          runtimeCleared: false,
          ...(outcome.runtimeState
            ? { runtimeState: outcome.runtimeState }
            : {}),
        };
      }
    }
  }

  if (outcome.runtimeCleared === false) {
    if (outcome.runtimeState) {
      adoptAuthoritativeFutureCooldown(
        runner,
        outcome.runtimeState,
        Date.now(),
      );
    }
    return {
      ok: false,
      reason: "conflict",
      status: 409,
      runtimeCleared: false,
      ...(outcome.runtimeState ? { runtimeState: outcome.runtimeState } : {}),
    };
  }

  const hadConcurrentTransition =
    (runner.outboundRateLimitGeneration ?? 0) !== capturedRunnerGen ||
    (capturedAdapterGen !== undefined &&
      runner.adapter.getRateLimitGeneration?.() !== capturedAdapterGen);
  const clearResult: ConditionalRateLimitClearResult = {
    shouldClear: true,
    capturedCode: trackedCode,
    capturedCooldownUntil: trackedCooldownUntil,
    capturedRunnerGen,
    capturedAdapterGen,
    fields: {},
  };
  await commitConditionalRateLimitClear(
    runner,
    deps.teamHub,
    clearResult,
    {},
    outcome.runtimeCleared,
  );
  if (
    hadConcurrentTransition ||
    isAdapterPreflightBlockingRuntimeUpdate(
      runner.adapter.canSend?.(),
      update.runtimeStatus,
    )
  ) {
    return {
      ok: false,
      reason: "conflict",
      status: 409,
      ...(outcome.runtimeCleared !== undefined
        ? { runtimeCleared: outcome.runtimeCleared }
        : {}),
      ...(outcome.runtimeState ? { runtimeState: outcome.runtimeState } : {}),
    };
  }
  return outcome;
}
