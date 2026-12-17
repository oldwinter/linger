import { randomUUID } from "node:crypto";

import type {
  OutboundBeforePhysicalSendHook,
  OutboundDisarmPhysicalSendHook,
  OutboundDisarmPhysicalSendResult,
} from "./adapter.js";
import {
  isAmbiguousDeliveryOutcome,
  isConfirmedNotSentOutcome,
  isRunnerActive,
  recordRunnerSendFailureRateLimitState,
  reportSendFailureDetailed,
  serializeOutboundEventProgress,
  stripTransientOutboundProgressFields,
  withAmbiguousOutboundProgress,
  withInFlightOutboundProgress,
  type AmbiguousOutboundStage,
  type OutboundDeliveryContext,
  type OutboundEventProgress,
  type OutboundInFlightIntent,
  type OutboundRunnerState,
  type OutboundSendFailure,
  type PendingOutboundFailureReport,
} from "./outbound-delivery-helpers.js";
import { handleOutboundIntentConflict } from "./outbound-intent-conflict.js";
import {
  captureRunnerCardStateSnapshot,
  hasRunnerCardStateDrifted,
  reportStatusDetailedOrFallback,
} from "./outbound-intent-ledger.js";
import type { PendingCardTransition } from "./pending-card-codec.js";
import type {
  InternalIMChannelOutboundEvent,
  InternalIMChannelStatusReport,
} from "./teamhub-client.js";

export { runConditionalAdapterStatusClear } from "./adapter-runtime-clear.js";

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
): Promise<boolean> {
  if (
    runner.foreignIntentWatch ||
    ctx.intentLedger?.isReadOnlyWatching(runner.bindingId)
  ) {
    // Strictly read-only while watching another writer's live intent or
    // awaiting 409 conflict read-back; never promote or CAS-clear it.
    return false;
  }
  let current = progress;
  if (!current.ambiguousDelivery && current.inFlightIntent) {
    const intent = current.inFlightIntent;
    const effectiveEpoch =
      intent.roomEpoch ?? roomCas.expected_outbound_room_epoch;
    if (ctx.intentLedger) {
      const ownership = ctx.intentLedger.resolveOwnedIntentState(
        runner.bindingId,
        intent.intentId,
        intent.roomId,
        effectiveEpoch,
      );
      if (ownership === "pending_settlement") {
        // R16-P1-2: Disk/ledger holds a confirmed settlement (e.g. written by B
        // after this instance was constructed). Replay that confirmed 2xx/revoke
        // settlement first and NEVER mark a confirmed delivery as ambiguous.
        const settled = await ctx.intentLedger.settlePendingForRunner(runner, {
          teamHub: ctx.teamHub,
          logger: ctx.logger,
          ...(ctx.reconcileBestEffort
            ? { reconcileBestEffort: ctx.reconcileBestEffort }
            : {}),
          ...(ctx.scheduleRetry
            ? {
                scheduleRetry: (delayMs: number) => {
                  ctx.scheduleRetry?.(runner, delayMs);
                },
              }
            : {}),
          onFailureReportCommitted: (failureReport) => {
            recordRunnerSendFailureRateLimitState(runner, failureReport);
          },
        });
        if (!settled || !isRunnerActive(runner, eventRoomId)) {
          return false;
        }
        if (event.room_seq <= runner.outboundSeq) {
          return true;
        }
        ctx.scheduleRetry?.(runner, 50);
        return false;
      }
      if (ownership === "unowned") {
        // R14-P1-4: Never CAS-promote an unproven active `inFlightIntent` to
        // `ambiguousDelivery` (for example, on an empty-ledger cold start seeing
        // another live instance's `tok2`). Enter strictly read-only watch instead.
        ctx.intentLedger.markForeignIntentWatch({
          bindingId: runner.bindingId,
          foreignIntentId: intent.intentId,
          roomId: intent.roomId,
          roomSeq: intent.roomSeq,
          roomEpoch: effectiveEpoch,
        });
        runner.foreignIntentWatch = {
          ...(intent.intentId ? { intentId: intent.intentId } : {}),
          roomId: intent.roomId,
          roomSeq: intent.roomSeq,
          ...(effectiveEpoch !== undefined
            ? { roomEpoch: effectiveEpoch }
            : {}),
        };
        runner.outboundProgress = undefined;
        runner.armedCardProgressKey = undefined;
        ctx.scheduleRetry?.(
          runner,
          ctx.intentLedger.nextForeignIntentWatchDelayMs(runner.bindingId),
        );
        return false;
      }
    }
    const errorCode =
      runner.adapter.provider === "discord"
        ? "DISCORD_AMBIGUOUS_DELIVERY"
        : "CHANNEL_AMBIGUOUS_DELIVERY";
    const promoted = withAmbiguousOutboundProgress(
      current,
      intent.stage,
      intent.index,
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
    const preEpoch = runner.outboundRoomEpoch;
    const failure = {
      errorCode: ambiguous.errorCode,
      runtimeStatus: "error" as const,
      ambiguousDelivery: true,
    };
    const expectedCas = current.ambiguousIntentId
      ? {
          ...roomCas,
          expected_outbound_intent_id: current.ambiguousIntentId,
        }
      : roomCas;
    const outcome = await reportSendFailureDetailed(
      ctx,
      runner.bindingId,
      failure,
      { outbound_progress: serializeOutboundEventProgress(current) },
      expectedCas,
    );
    if (outcome.ok) {
      if (current.ambiguousIntentId) {
        ctx.intentLedger?.clearIntentForRoomEpoch(
          runner.bindingId,
          current.ambiguousIntentId,
          eventRoomId,
          roomCas.expected_outbound_room_epoch,
        );
      }
      if (
        !isRunnerActive(runner, eventRoomId) ||
        runner.outboundRoomEpoch !== preEpoch
      ) {
        return false;
      }
      recordRunnerSendFailureRateLimitState(runner, failure);
      if (runner.outboundProgress === current) {
        const {
          ambiguousPersistPending: _pending,
          ambiguousIntentId: _intentId,
          ...settled
        } = current;
        runner.outboundProgress = settled;
      }
    } else if (outcome.reason === "conflict") {
      await handleOutboundIntentConflict(
        runner,
        buildConflictDeps(runner, ctx),
        {
          intentId: current.ambiguousIntentId,
          roomId: eventRoomId,
          roomSeq: event.room_seq,
          roomEpoch: roomCas.expected_outbound_room_epoch,
          source: "ambiguous_promote",
        },
      );
      return false;
    } else if (outcome.reason === "uncertain") {
      recordRunnerSendFailureRateLimitState(runner, failure);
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

const ABORTED_INTENT_CLEANUP_TIMEOUT_MS = 2_500;

function combineOptionalAbortSignals(
  a?: AbortSignal,
  b?: AbortSignal,
): AbortSignal | undefined {
  if (a && b && a !== b) {
    return AbortSignal.any([a, b]);
  }
  return a ?? b;
}

export function buildIntentRoomCas(
  intent: OutboundInFlightIntent,
  fallback: OutboundRoomCasFields,
): OutboundRoomCasFields {
  return {
    outbound_room_id: intent.roomId,
    expected_outbound_room_id: intent.roomId,
    ...(intent.roomEpoch !== undefined
      ? { expected_outbound_room_epoch: intent.roomEpoch }
      : fallback.expected_outbound_room_epoch !== undefined
        ? {
            expected_outbound_room_epoch: fallback.expected_outbound_room_epoch,
          }
        : {}),
  };
}

export function buildConflictDeps(
  runner: OutboundRunnerState,
  ctx: OutboundDeliveryContext,
) {
  return {
    teamHub: ctx.teamHub,
    logger: ctx.logger,
    ...(ctx.intentLedger ? { intentLedger: ctx.intentLedger } : {}),
    ...(ctx.reconcileBestEffort
      ? { reconcileBestEffort: ctx.reconcileBestEffort }
      : {}),
    ...(ctx.scheduleRetry
      ? {
          scheduleRetry: (delayMs: number) => {
            ctx.scheduleRetry?.(runner, delayMs);
          },
        }
      : {}),
  };
}

export function buildPendingCheckpointProgress(
  cleaned: OutboundEventProgress,
  intentId: string | undefined,
  roomEpoch: number | undefined,
  patch: Record<string, unknown> | undefined,
  failureReport?: PendingOutboundFailureReport,
): OutboundEventProgress {
  return {
    ...stripTransientOutboundProgressFields(cleaned),
    checkpointPersistPending: true,
    ...(intentId ? { pendingCheckpointIntentId: intentId } : {}),
    ...(roomEpoch !== undefined
      ? { pendingCheckpointRoomEpoch: roomEpoch }
      : {}),
    ...(patch ? { pendingCheckpointPatch: patch } : {}),
    ...(failureReport ? { pendingCheckpointFailure: failureReport } : {}),
  };
}

/**
 * Atomically revokes an armed `inFlightIntent` by its exact `intentId` and
 * room CAS when 0 physical external POSTs were ever issued (for example,
 * pause/stop/abort/airgap while arming or immediately before POST). Uses an
 * independent short timeout signal so an already-aborted business
 * `AbortSignal` never blocks cleanup, and ONLY revokes this exact intent.
 * On transient 503/network failure, promotes the revocation record into the
 * Supervisor-level cross-runner ledger so pause/stop/rebuild never loses it;
 * on HTTP 409 conflict, halts all writes immediately and reconciles read-back.
 */
async function revokeUnpostedOutboundIntent(
  runner: OutboundRunnerState,
  ctx: OutboundDeliveryContext,
  progressWithIntent: OutboundEventProgress,
  adapterStatePatch: Record<string, unknown> | undefined,
  roomCas: OutboundRoomCasFields,
): Promise<{
  readonly progress: OutboundEventProgress;
  readonly revoked: boolean;
  readonly conflicted: boolean;
}> {
  const intent = progressWithIntent.inFlightIntent;
  const cleaned = stripTransientOutboundProgressFields(progressWithIntent);
  if (!intent) {
    return { progress: cleaned, revoked: true, conflicted: false };
  }
  const effectiveCas = buildIntentRoomCas(intent, roomCas);
  const effectiveEpoch = effectiveCas.expected_outbound_room_epoch;
  const cleanupReport: InternalIMChannelStatusReport = {
    ...effectiveCas,
    ...(intent.intentId
      ? { expected_outbound_intent_id: intent.intentId }
      : {}),
    adapter_state_patch: {
      ...adapterStatePatch,
      outbound_progress: serializeOutboundEventProgress(cleaned),
    },
  };
  const preRoomId = runner.roomId;
  const preEpoch = runner.outboundRoomEpoch;
  const res = await reportStatusDetailedOrFallback(
    ctx.teamHub,
    runner.bindingId,
    cleanupReport,
    AbortSignal.timeout(ABORTED_INTENT_CLEANUP_TIMEOUT_MS),
  );
  if (res.ok) {
    if (intent.intentId) {
      ctx.intentLedger?.clearIntentForRoomEpoch(
        runner.bindingId,
        intent.intentId,
        intent.roomId,
        effectiveEpoch,
      );
    }
    const currentLocal = runner.outboundProgress;
    if (
      runner.roomId === preRoomId &&
      runner.outboundRoomEpoch === preEpoch &&
      currentLocal &&
      currentLocal.roomId === progressWithIntent.roomId &&
      currentLocal.roomSeq === progressWithIntent.roomSeq &&
      (!intent.intentId ||
        !currentLocal.inFlightIntent ||
        currentLocal.inFlightIntent.intentId === intent.intentId)
    ) {
      runner.outboundProgress = cleaned;
    }
    return { progress: cleaned, revoked: true, conflicted: false };
  }
  if (res.reason === "conflict") {
    await handleOutboundIntentConflict(runner, buildConflictDeps(runner, ctx), {
      intentId: intent.intentId,
      roomId: intent.roomId,
      roomSeq: intent.roomSeq,
      roomEpoch: effectiveEpoch,
      source: "zero_post_revoke",
    });
    return {
      progress: runner.outboundProgress ?? cleaned,
      revoked: false,
      conflicted: true,
    };
  }
  if (res.reason === "not_found" || res.reason === "invalid") {
    if (intent.intentId) {
      ctx.intentLedger?.clearIntent(runner.bindingId, intent.intentId);
    }
    return { progress: cleaned, revoked: false, conflicted: true };
  }
  if (intent.intentId) {
    ctx.intentLedger?.recordPending({
      kind: "zero_post_revoke",
      bindingId: runner.bindingId,
      intentId: intent.intentId,
      roomId: intent.roomId,
      roomSeq: intent.roomSeq,
      roomEpoch: effectiveEpoch,
      confirmedProgress: cleaned,
      ...(adapterStatePatch ? { adapterStatePatch } : {}),
    });
  }
  ctx.logger.log("warn", "channels.outbound_in_flight_intent_revoke_failed", {
    binding_id: runner.bindingId,
    room_seq: intent.roomSeq,
    stage: intent.stage,
    index: intent.index,
    ...(intent.intentId ? { intent_id: intent.intentId } : {}),
  });
  const pendingCheckpoint = buildPendingCheckpointProgress(
    cleaned,
    intent.intentId,
    effectiveEpoch,
    adapterStatePatch,
  );
  const currentLocal = runner.outboundProgress;
  if (
    isRunnerActive(runner, intent.roomId) &&
    currentLocal &&
    currentLocal.roomId === progressWithIntent.roomId &&
    currentLocal.roomSeq === progressWithIntent.roomSeq &&
    (!intent.intentId ||
      !currentLocal.inFlightIntent ||
      currentLocal.inFlightIntent.intentId === intent.intentId)
  ) {
    runner.outboundProgress = pendingCheckpoint;
    return { progress: pendingCheckpoint, revoked: false, conflicted: false };
  }
  return { progress: cleaned, revoked: false, conflicted: false };
}

/**
 * Write-Ahead Intent barrier: persists `inFlightIntent` (and optional
 * `pending_card_transition`) into TeamHub BEFORE dispatching a non-idempotent
 * external channel POST. If persistence fails or the runner pauses/aborts
 * before the response returns (0 physical POSTs), atomically CAS-revokes our
 * exact `intentId` with an independent short timeout and returns `undefined`
 * so the caller aborts before ever touching the external API.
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
  callSignal?: AbortSignal,
): Promise<OutboundEventProgress | undefined> {
  if (callSignal?.aborted || !isRunnerActive(runner, eventRoomId)) {
    return undefined;
  }
  const preRoomId = runner.roomId;
  const preEpoch = runner.outboundRoomEpoch;
  const preArmSnapshot = captureRunnerCardStateSnapshot(runner);
  const effectiveIntentEpoch =
    intent?.roomEpoch ?? roomCas.expected_outbound_room_epoch;
  if (intent?.intentId && ctx.intentLedger) {
    const ownerProofSaved = ctx.intentLedger.recordOwnerArmed({
      bindingId: runner.bindingId,
      intentId: intent.intentId,
      roomId: intent.roomId,
      roomSeq: intent.roomSeq,
      roomEpoch: effectiveIntentEpoch,
    });
    if (!ownerProofSaved) {
      ctx.logger.log("warn", "channels.outbound_in_flight_intent_wal_failed", {
        binding_id: runner.bindingId,
        room_seq: intent.roomSeq,
        stage: intent.stage,
        index: intent.index,
        owner_proof_failed: true,
      });
      return undefined;
    }
  }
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
  const armReport: InternalIMChannelStatusReport = {
    ...roomCas,
    adapter_state_patch: walPatch,
  };
  const armSignal = combineOptionalAbortSignals(runner.signal, callSignal);
  let walSaved: boolean;
  let walUncertain: boolean;
  let walConflict = false;
  if (ctx.teamHub.reportStatusDetailed) {
    const res = await ctx.teamHub.reportStatusDetailed(
      runner.bindingId,
      armReport,
      armSignal,
    );
    walSaved = res.ok;
    walUncertain = !res.ok && res.reason === "uncertain";
    walConflict = !res.ok && res.reason === "conflict";
  } else {
    walSaved = await ctx.teamHub.reportStatus(runner.bindingId, armReport);
    walUncertain = !walSaved;
  }
  if (walConflict) {
    if (intent?.intentId) {
      ctx.intentLedger?.clearOwnerArmed(
        runner.bindingId,
        intent.intentId,
        intent.roomId,
        effectiveIntentEpoch,
      );
    }
    const conflictOutcome = await handleOutboundIntentConflict(
      runner,
      buildConflictDeps(runner, ctx),
      {
        roomId: intent?.roomId ?? eventRoomId,
        roomSeq: intent?.roomSeq ?? progress.roomSeq,
        roomEpoch: roomCas.expected_outbound_room_epoch,
        source: intent ? "arm_intent" : "arm_transition",
      },
    );
    if (
      conflictOutcome === "cleared" &&
      runner.roomId === preRoomId &&
      runner.outboundRoomEpoch === preEpoch &&
      runner.outboundSeq < progress.roomSeq &&
      !runner.outboundProgress?.ambiguousDelivery
    ) {
      const cooldownMs = runner.activeOutboundRateLimitCooldownUntil
        ? Date.parse(runner.activeOutboundRateLimitCooldownUntil)
        : Number.NaN;
      if (!Number.isFinite(cooldownMs) || cooldownMs <= Date.now()) {
        ctx.scheduleRetry?.(runner, 250);
      }
    }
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
        conflict: true,
      },
    );
    return undefined;
  }
  const stateDrifted = hasRunnerCardStateDrifted(runner, preArmSnapshot);
  const supersededDuringArm =
    stateDrifted &&
    (runner.outboundSeq !== preArmSnapshot.watermark ||
      runner.pendingCard !== undefined ||
      runner.initialActiveCardRef !== undefined);
  const abortedOrInactive =
    Boolean(callSignal?.aborted) ||
    !isRunnerActive(runner, eventRoomId) ||
    runner.roomId !== preRoomId ||
    runner.outboundRoomEpoch !== preEpoch ||
    supersededDuringArm;
  if (!walSaved || abortedOrInactive) {
    if (intent && (walSaved || walUncertain)) {
      await revokeUnpostedOutboundIntent(
        runner,
        ctx,
        nextProgress,
        adapterStatePatch,
        roomCas,
      );
    } else if (intent?.intentId) {
      ctx.intentLedger?.clearOwnerArmed(
        runner.bindingId,
        intent.intentId,
        intent.roomId,
        effectiveIntentEpoch,
      );
    }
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
      !stateDrifted &&
      runner.pendingCard &&
      runner.pendingCard.decisionId !== pendingTransition.decisionId
    ) {
      runner.adapter.syncPendingCard?.(undefined);
    }
  }
  return nextProgress;
}

export type CleanCheckpointPersistResult =
  | { readonly status: "saved"; readonly progress: OutboundEventProgress }
  | { readonly status: "conflict" }
  | { readonly status: "uncertain" };

/**
 * Persists a clean resumable `outbound_progress` checkpoint (`inFlightIntent`
 * cleared) to TeamHub under strict `expected_outbound_intent_id` + room/epoch
 * CAS. Never falls back to an unguarded room-only write when intent CAS is
 * enabled, and on HTTP 409 immediately stops writing and reconciles read-back.
 */
export async function persistCleanOutboundProgressCheckpointDetailed(
  runner: OutboundRunnerState,
  ctx: OutboundDeliveryContext,
  eventRoomId: string,
  progress: OutboundEventProgress,
  adapterStatePatch: Record<string, unknown> | undefined,
  roomCas: OutboundRoomCasFields,
  expectedIntentId: string | undefined,
  source: string,
  failureReport?: PendingOutboundFailureReport,
): Promise<CleanCheckpointPersistResult> {
  if (!isRunnerActive(runner, eventRoomId)) {
    return { status: "uncertain" };
  }
  if (
    runner.adapter.capabilities.persistInFlightIntentBeforeSend &&
    !expectedIntentId
  ) {
    await handleOutboundIntentConflict(runner, buildConflictDeps(runner, ctx), {
      roomId: eventRoomId,
      roomSeq: progress.roomSeq,
      roomEpoch: roomCas.expected_outbound_room_epoch,
      source: `${source}_missing_intent_id`,
    });
    return { status: "conflict" };
  }
  const cleaned = stripTransientOutboundProgressFields(progress);
  const mergedPatch =
    progress.pendingCheckpointPatch || adapterStatePatch
      ? { ...progress.pendingCheckpointPatch, ...adapterStatePatch }
      : undefined;
  const preEpoch = runner.outboundRoomEpoch;
  const res = await reportStatusDetailedOrFallback(
    ctx.teamHub,
    runner.bindingId,
    {
      ...roomCas,
      ...(expectedIntentId
        ? { expected_outbound_intent_id: expectedIntentId }
        : {}),
      ...(failureReport?.runtimeStatus
        ? { runtime_status: failureReport.runtimeStatus }
        : {}),
      ...(failureReport?.errorCode
        ? { runtime_error_code: failureReport.errorCode }
        : {}),
      ...(failureReport?.cooldownUntil
        ? { cooldown_until: failureReport.cooldownUntil }
        : {}),
      adapter_state_patch: {
        ...mergedPatch,
        outbound_progress: serializeOutboundEventProgress(cleaned),
      },
    },
  );
  if (res.ok) {
    if (expectedIntentId) {
      ctx.intentLedger?.clearIntentForRoomEpoch(
        runner.bindingId,
        expectedIntentId,
        eventRoomId,
        roomCas.expected_outbound_room_epoch,
      );
    }
    if (
      !isRunnerActive(runner, eventRoomId) ||
      runner.outboundRoomEpoch !== preEpoch
    ) {
      return { status: "uncertain" };
    }
    runner.outboundProgress = cleaned;
    return { status: "saved", progress: cleaned };
  }
  if (res.reason === "conflict") {
    await handleOutboundIntentConflict(runner, buildConflictDeps(runner, ctx), {
      intentId: expectedIntentId,
      roomId: eventRoomId,
      roomSeq: progress.roomSeq,
      roomEpoch: roomCas.expected_outbound_room_epoch,
      source,
    });
    return { status: "conflict" };
  }
  if (res.reason === "not_found" || res.reason === "invalid") {
    if (expectedIntentId) {
      ctx.intentLedger?.clearIntent(runner.bindingId, expectedIntentId);
    }
    return { status: "conflict" };
  }
  return { status: "uncertain" };
}

export async function persistCleanOutboundProgressCheckpoint(
  runner: OutboundRunnerState,
  ctx: OutboundDeliveryContext,
  eventRoomId: string,
  progress: OutboundEventProgress,
  adapterStatePatch: Record<string, unknown> | undefined,
  roomCas: OutboundRoomCasFields,
  expectedIntentId?: string,
): Promise<OutboundEventProgress | undefined> {
  const res = await persistCleanOutboundProgressCheckpointDetailed(
    runner,
    ctx,
    eventRoomId,
    progress,
    adapterStatePatch,
    roomCas,
    expectedIntentId,
    "clean_checkpoint",
  );
  return res.status === "saved" ? res.progress : undefined;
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
  readonly checkpointCompletedStep: (
    hasMoreSteps: boolean,
    completedIntent?: OutboundInFlightIntent,
  ) => Promise<boolean>;
  readonly getActiveArmedIntent: () => OutboundInFlightIntent | undefined;
  readonly clearActiveArmedIntent: () => void;
  readonly recordPost2xxPendingCheckpoint: (
    confirmedProgress: OutboundEventProgress,
    patch?: Record<string, unknown>,
  ) => void;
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
  let activeArmedIntent: OutboundInFlightIntent | undefined =
    getProgress()?.inFlightIntent;

  const persistIntent = async (
    stage: AmbiguousOutboundStage,
    index: number,
    includePendingTransition = false,
    callSignal?: AbortSignal,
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
          intentId: randomUUID(),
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
      callSignal,
    );
    if (!updated) return false;
    setProgress(updated);
    if (intent) {
      activeArmedIntent = intent;
    }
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
      const ok = await persistIntent(
        stage,
        index,
        includePendingTransition,
        callSignal,
      );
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
          activeArmedIntent = undefined;
        }
        isArmed = false;
        return false;
      }
      isArmed = persistInFlightIntent;
      return true;
    };
    const disarmPhysicalSend: OutboundDisarmPhysicalSendHook | undefined =
      persistInFlightIntent
        ? async (
            callSignal?: AbortSignal,
          ): Promise<OutboundDisarmPhysicalSendResult> => {
            if (callSignal?.aborted) {
              return "transient_failed";
            }
            const cur = getProgress();
            if (!isArmed && !cur?.inFlightIntent) {
              return "disarmed";
            }
            if (!cur?.inFlightIntent) {
              isArmed = false;
              activeArmedIntent = undefined;
              return "disarmed";
            }
            const res = await persistCleanOutboundProgressCheckpointDetailed(
              runner,
              ctx,
              eventRoomId,
              cur,
              getAdapterStatePatch(),
              buildIntentRoomCas(cur.inFlightIntent, roomCas()),
              cur.inFlightIntent.intentId,
              "short_429_disarm",
            );
            if (res.status === "saved") {
              setProgress(res.progress);
              isArmed = false;
              activeArmedIntent = undefined;
              return "disarmed";
            }
            if (res.status === "conflict") {
              isArmed = false;
              activeArmedIntent = undefined;
              return "conflict";
            }
            return "transient_failed";
          }
        : undefined;
    return {
      beforePhysicalSend,
      ...(disarmPhysicalSend ? { disarmPhysicalSend } : {}),
    };
  };

  const recordPost2xxPendingCheckpoint = (
    confirmedProgress: OutboundEventProgress,
    patch?: Record<string, unknown>,
    intentOverride?: OutboundInFlightIntent,
  ): void => {
    const intent =
      intentOverride ?? activeArmedIntent ?? confirmedProgress.inFlightIntent;
    const effectiveCas = intent
      ? buildIntentRoomCas(intent, roomCas())
      : roomCas();
    const effectiveEpoch = effectiveCas.expected_outbound_room_epoch;
    const cleaned = stripTransientOutboundProgressFields(confirmedProgress);
    if (intent?.intentId) {
      ctx.intentLedger?.recordPending({
        kind: "post_2xx_checkpoint",
        bindingId: runner.bindingId,
        intentId: intent.intentId,
        roomId: intent.roomId,
        roomSeq: intent.roomSeq,
        roomEpoch: effectiveEpoch,
        confirmedProgress: cleaned,
        ...(patch ? { adapterStatePatch: patch } : {}),
      });
    }
    const pendingCheckpoint = buildPendingCheckpointProgress(
      cleaned,
      intent?.intentId,
      effectiveEpoch,
      patch,
    );
    setProgress(pendingCheckpoint);
    if (
      runner.outboundProgress &&
      runner.outboundProgress.roomId === confirmedProgress.roomId &&
      runner.outboundProgress.roomSeq === confirmedProgress.roomSeq
    ) {
      runner.outboundProgress = pendingCheckpoint;
    }
    activeArmedIntent = undefined;
  };

  const checkpointCompletedStep = async (
    hasMoreSteps: boolean,
    completedIntent?: OutboundInFlightIntent,
  ): Promise<boolean> => {
    const progress = getProgress();
    if (!persistInFlightIntent || !progress) {
      return true;
    }
    if (!hasMoreSteps) {
      if (completedIntent) {
        activeArmedIntent = completedIntent;
      }
      return true;
    }
    const intent =
      completedIntent ?? activeArmedIntent ?? progress.inFlightIntent;
    const patch = getAdapterStatePatch();
    const effectiveCas = intent
      ? buildIntentRoomCas(intent, roomCas())
      : roomCas();
    const res = await persistCleanOutboundProgressCheckpointDetailed(
      runner,
      ctx,
      eventRoomId,
      progress,
      patch,
      effectiveCas,
      intent?.intentId,
      "post_2xx_checkpoint",
    );
    if (res.status === "saved") {
      activeArmedIntent = undefined;
      setProgress(res.progress);
      return true;
    }
    if (res.status === "conflict") {
      activeArmedIntent = undefined;
      return false;
    }
    recordPost2xxPendingCheckpoint(progress, patch, intent);
    return false;
  };

  return {
    makeStepBarrier,
    checkpointCompletedStep,
    getActiveArmedIntent: () => activeArmedIntent,
    clearActiveArmedIntent: () => {
      activeArmedIntent = undefined;
    },
    recordPost2xxPendingCheckpoint: (confirmedProgress, patch) => {
      recordPost2xxPendingCheckpoint(confirmedProgress, patch);
    },
  };
}

/**
 * Clears an in-flight intent when a send aborted with `confirmedNotSent === true`
 * (for example, pre-send `/active` returning HTTP 503, pause/stop/airgap before
 * physical POST, or pre-send cancellation) using exact `intentId` + room CAS
 * and an independent short timeout signal so transient pre-send aborts never
 * wedge the channel as ambiguous and never wipe a newer intent. When
 * `confirmedNotSent` is false (mid-flight abort), keeps `inFlightIntent` intact
 * so the next poll or restart fails closed without duplicating the POST.
 */
export async function clearAbortedOutboundIntentDetailed(
  runner: OutboundRunnerState,
  ctx: OutboundDeliveryContext,
  _eventRoomId: string,
  progress: OutboundEventProgress | undefined,
  confirmedNotSent: boolean,
  adapterStatePatch: Record<string, unknown> | undefined,
  roomCas: OutboundRoomCasFields,
): Promise<{
  readonly progress: OutboundEventProgress | undefined;
  readonly revoked: boolean;
  readonly conflicted: boolean;
}> {
  if (!progress?.inFlightIntent || !confirmedNotSent) {
    return { progress, revoked: true, conflicted: false };
  }
  return revokeUnpostedOutboundIntent(
    runner,
    ctx,
    progress,
    adapterStatePatch,
    roomCas,
  );
}

export async function clearAbortedOutboundIntent(
  runner: OutboundRunnerState,
  ctx: OutboundDeliveryContext,
  eventRoomId: string,
  progress: OutboundEventProgress | undefined,
  confirmedNotSent: boolean,
  adapterStatePatch: Record<string, unknown> | undefined,
  roomCas: OutboundRoomCasFields,
): Promise<OutboundEventProgress | undefined> {
  const result = await clearAbortedOutboundIntentDetailed(
    runner,
    ctx,
    eventRoomId,
    progress,
    confirmedNotSent,
    adapterStatePatch,
    roomCas,
  );
  return result.progress;
}

/**
 * Reports an outbound send failure to TeamHub under strict original
 * `expected_outbound_intent_id` CAS whenever an `inFlightIntent` was armed,
 * halts all writes immediately on HTTP 409 conflict to reconcile read-back,
 * and records confirmed-not-sent 503 failures into the Supervisor-level
 * cross-runner ledger so pause/stop/rebuild never loses the pending revoke.
 */
export async function reportOutboundFailureAndPause(
  runner: OutboundRunnerState,
  ctx: OutboundDeliveryContext,
  eventRoomId: string,
  failure: OutboundSendFailure,
  options: {
    readonly progress: OutboundEventProgress | undefined;
    readonly activeArmedIntent: OutboundInFlightIntent | undefined;
    readonly deferredWatermark: boolean;
    readonly persistInFlightIntent: boolean;
    readonly adapterStatePatch: Record<string, unknown> | undefined;
    readonly roomCas: OutboundRoomCasFields;
    readonly ambiguousStep?: {
      readonly stage: AmbiguousOutboundStage;
      readonly index: number;
    };
    readonly setProgress: (next: OutboundEventProgress | undefined) => void;
    readonly clearActiveArmedIntent: () => void;
  },
): Promise<false> {
  const {
    progress,
    deferredWatermark,
    persistInFlightIntent,
    adapterStatePatch,
    roomCas,
    ambiguousStep,
    setProgress,
    clearActiveArmedIntent,
  } = options;
  const originalIntent = progress?.inFlightIntent ?? options.activeArmedIntent;
  const isAmbiguous = isAmbiguousDeliveryOutcome(failure);
  const preserveInFlightAmbiguity =
    ambiguousStep !== undefined &&
    (isAmbiguous ||
      (persistInFlightIntent && !isConfirmedNotSentOutcome(failure)));
  if (!isRunnerActive(runner, eventRoomId)) {
    if (
      deferredWatermark &&
      progress &&
      originalIntent &&
      !preserveInFlightAmbiguity
    ) {
      const armed = progress.inFlightIntent
        ? progress
        : withInFlightOutboundProgress(progress, originalIntent);
      setProgress(
        await clearAbortedOutboundIntent(
          runner,
          ctx,
          eventRoomId,
          armed,
          true,
          adapterStatePatch,
          roomCas,
        ),
      );
      clearActiveArmedIntent();
    }
    return false;
  }
  const canonicalCooldown = recordRunnerSendFailureRateLimitState(
    runner,
    isAmbiguous
      ? { ...failure, runtimeStatus: failure.runtimeStatus ?? "error" }
      : failure,
  );
  const stripOutboundProgressKey = (
    patch: Record<string, unknown> | undefined,
  ): Record<string, unknown> | undefined => {
    if (!patch) return undefined;
    if (!Object.prototype.hasOwnProperty.call(patch, "outbound_progress")) {
      return patch;
    }
    const { outbound_progress: _omitted, ...rest } = patch;
    return Object.keys(rest).length > 0 ? rest : undefined;
  };
  let nextProgress = progress;
  if (deferredWatermark && progress) {
    if (preserveInFlightAmbiguity) {
      nextProgress = withAmbiguousOutboundProgress(
        originalIntent && !progress.inFlightIntent
          ? withInFlightOutboundProgress(progress, originalIntent)
          : progress,
        ambiguousStep.stage,
        ambiguousStep.index,
        failure.errorCode,
        true,
      );
    } else {
      nextProgress = stripTransientOutboundProgressFields(progress);
    }
  }
  // When in-flight intent CAS is enabled (`persistInFlightIntent === true`),
  // NEVER write `outbound_progress` unless THIS caller currently owns an armed
  // `originalIntent` (cleared under `expected_outbound_intent_id` CAS). When an
  // earlier short-429 disarm already revoked our intent before sleeping (or no
  // intent was armed before a pre-send cooldown/failure), write ZERO
  // `outbound_progress` so another writer's live `tok2` can never be clobbered.
  const shouldWriteOutboundProgress = Boolean(
    deferredWatermark &&
    nextProgress &&
    (!persistInFlightIntent || originalIntent !== undefined),
  );
  const failurePatch = shouldWriteOutboundProgress
    ? {
        ...adapterStatePatch,
        outbound_progress: serializeOutboundEventProgress(nextProgress!),
      }
    : stripOutboundProgressKey(adapterStatePatch);
  const baseCas = originalIntent
    ? buildIntentRoomCas(originalIntent, roomCas)
    : roomCas;
  const expectedCas =
    deferredWatermark && originalIntent?.intentId
      ? {
          ...baseCas,
          expected_outbound_intent_id: originalIntent.intentId,
        }
      : baseCas;
  const preEpoch = runner.outboundRoomEpoch;
  const outcome = await reportSendFailureDetailed(
    ctx,
    runner.bindingId,
    failure,
    failurePatch,
    expectedCas,
    canonicalCooldown,
  );
  clearActiveArmedIntent();
  if (outcome.ok) {
    if (originalIntent?.intentId) {
      ctx.intentLedger?.clearIntentForRoomEpoch(
        runner.bindingId,
        originalIntent.intentId,
        originalIntent.roomId,
        baseCas.expected_outbound_room_epoch,
      );
    }
    if (
      !isRunnerActive(runner, eventRoomId) ||
      runner.outboundRoomEpoch !== preEpoch
    ) {
      return false;
    }
    if (shouldWriteOutboundProgress && nextProgress) {
      let settled = nextProgress;
      if (isAmbiguous && settled.ambiguousPersistPending) {
        const {
          ambiguousPersistPending: _pending,
          ambiguousIntentId: _ambIntent,
          ...cleanAmb
        } = settled;
        settled = cleanAmb;
      }
      setProgress(settled);
      runner.outboundProgress = settled;
    }
    if (failure.cooldownSec && failure.cooldownSec > 0) {
      ctx.scheduleRetry?.(runner, failure.cooldownSec * 1000);
    }
    return false;
  }
  if (outcome.reason === "conflict") {
    await handleOutboundIntentConflict(runner, buildConflictDeps(runner, ctx), {
      intentId: originalIntent?.intentId,
      roomId: originalIntent?.roomId ?? eventRoomId,
      roomSeq: originalIntent?.roomSeq ?? progress?.roomSeq ?? 0,
      roomEpoch: baseCas.expected_outbound_room_epoch,
      source: "failure_pause",
    });
    return false;
  }
  if (outcome.reason === "not_found" || outcome.reason === "invalid") {
    if (originalIntent?.intentId) {
      ctx.intentLedger?.clearIntentForRoomEpoch(
        runner.bindingId,
        originalIntent.intentId,
        originalIntent.roomId,
        baseCas.expected_outbound_room_epoch,
      );
    }
    return false;
  }
  if (shouldWriteOutboundProgress && nextProgress) {
    if (preserveInFlightAmbiguity) {
      setProgress(nextProgress);
      runner.outboundProgress = nextProgress;
    } else if (originalIntent?.intentId) {
      const effectiveEpoch = baseCas.expected_outbound_room_epoch;
      const failureReport: PendingOutboundFailureReport = {
        ...(failure.runtimeStatus
          ? { runtimeStatus: failure.runtimeStatus }
          : {}),
        errorCode: failure.errorCode,
        ...(canonicalCooldown ? { cooldownUntil: canonicalCooldown } : {}),
      };
      ctx.intentLedger?.recordPending({
        kind: "zero_post_revoke",
        bindingId: runner.bindingId,
        intentId: originalIntent.intentId,
        roomId: originalIntent.roomId,
        roomSeq: originalIntent.roomSeq,
        roomEpoch: effectiveEpoch,
        confirmedProgress: nextProgress,
        ...(adapterStatePatch ? { adapterStatePatch } : {}),
        failureReport,
      });
      const pendingCheckpoint = buildPendingCheckpointProgress(
        nextProgress,
        originalIntent.intentId,
        effectiveEpoch,
        adapterStatePatch,
        failureReport,
      );
      setProgress(pendingCheckpoint);
      runner.outboundProgress = pendingCheckpoint;
    } else {
      setProgress(nextProgress);
      runner.outboundProgress = nextProgress;
    }
  }
  if (failure.cooldownSec && failure.cooldownSec > 0) {
    ctx.scheduleRetry?.(runner, failure.cooldownSec * 1000);
  }
  return false;
}
